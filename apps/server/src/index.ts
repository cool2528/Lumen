/**
 * SendShuttle 传梭 · 本地 / 局域网服务端
 *
 * 一套服务同时提供：
 *   · 静态托管前端（PWA）
 *   · WebSocket 聊天 + WebRTC 信令
 *   · 文件中转（手机 ↔ 电脑，跨 NAT 时的兜底通道）
 *   · mDNS 广播，供桌面 / 原生客户端自动发现
 *
 * 启动：  npm run dev        (开发，热重载)
 *         npm run serve      (构建前端后启动)
 * 环境变量：
 *   PORT              默认 8787
 *   SENDSHUTTLE_DATA        中转文件目录，默认 ./data
 *   SENDSHUTTLE_WEB_DIST    前端构建产物目录
 *   SENDSHUTTLE_HOST        监听地址，默认 0.0.0.0
 *   SENDSHUTTLE_TAILNET_HOST  Tailscale 模式监听地址，同时监听本机回环
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  MAX_UPLOAD,
  RELAY_TTL,
  colorFromId,
  formatBytes,
  guessMime,
  isSafeInlineMime,
  normalizeRoom,
  parseByteRange,
  type ClientMsg,
  type Peer,
} from '@sendshuttle/shared';
import { RoomHub } from './rooms.ts';
import { FileStore, sanitizeName } from './storage.ts';
import { advertise, lanAddresses, type Advertiser } from './discovery.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
// 新变量优先。空串可显式清除从父进程继承的旧值，例如退出组网模式。
const config = (key: string) => process.env[`SENDSHUTTLE_${key}`] ?? process.env[`LUMEN_${key}`];
const TAILNET_HOST = config('TAILNET_HOST') || '';
const HOST = TAILNET_HOST ? '127.0.0.1' : config('HOST') || '0.0.0.0';
const hosts = [...new Set([TAILNET_HOST || HOST, HOST])];
const DATA_DIR = path.resolve(config('DATA') || path.resolve(HERE, '../data'));
const WEB_DIST = path.resolve(config('WEB_DIST') || path.resolve(HERE, '../../web/dist'));

const hub = new RoomHub(Boolean(TAILNET_HOST));
const store = new FileStore(DATA_DIR);

function serverOrigin(address: string): string {
  return `http://${address.includes(':') ? `[${address}]` : address}:${PORT}`;
}

/* ────────────────────────── HTTP ────────────────────────── */

const servers = hosts.map(() => http.createServer((req, res) => {
  handleHttp(req, res).catch((err) => {
    console.error('[sendshuttle] http error:', err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal error' }));
  });
}));

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return json(res, 400, { error: 'bad-path' });
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-lumen-name, x-lumen-mime');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'content-disposition, content-length, content-range, accept-ranges');

  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }

  /* ---------- API ---------- */

  if (pathname === '/api/health') {
    return json(res, 200, { ok: true, uptime: process.uptime(), ...hub.stats() });
  }

  if (pathname === '/api/info') {
    const lan = TAILNET_HOST ? [TAILNET_HOST] : lanAddresses();
    const stats = await store.stats();
    return json(res, 200, {
      app: 'Lumen', // 固定的协议标识，旧客户端通过它识别兼容服务。
      displayName: 'SendShuttle',
      version: '1.0.0',
      mode: TAILNET_HOST ? 'tailnet' : 'lan',
      port: PORT,
      host: HOST,
      lan,
      urls: lan.map(serverOrigin),
      relay: { ttl: RELAY_TTL, maxUpload: MAX_UPLOAD, files: stats.files, bytes: stats.bytes },
      serverTime: Date.now(),
    });
  }

  // 上传（中转）
  if (pathname === '/api/upload' && req.method === 'POST') {
    const clientIp = req.socket.remoteAddress || 'unknown';
    const retryAfter = checkUploadRateLimit(clientIp);
    if (retryAfter > 0) {
      res.setHeader('retry-after', String(retryAfter));
      return json(res, 429, { error: 'rate-limited', retryAfter });
    }
    const rawName =
      url.searchParams.get('name') ||
      (req.headers['x-lumen-name'] as string) ||
      `upload-${Date.now()}`;
    const name = sanitizeName(rawName);
    const mime =
      url.searchParams.get('mime') ||
      (req.headers['x-lumen-mime'] as string) ||
      guessMime(name);

    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > MAX_UPLOAD) {
      return json(res, 413, { error: 'payload-too-large', limit: MAX_UPLOAD });
    }

    try {
      const meta = await store.save(req, { name, mime, limit: MAX_UPLOAD });
      console.log(`[sendshuttle] 中转接收 ${meta.name} (${formatBytes(meta.size)}) → ${meta.id}`);
      return json(res, 200, { ...meta, url: `/api/file/${meta.id}` });
    } catch (err: any) {
      if (String(err?.message).includes('too-large')) {
        return json(res, 413, { error: 'payload-too-large', limit: MAX_UPLOAD });
      }
      return json(res, 400, { error: 'upload-failed' });
    }
  }

  // 下载
  if (pathname.startsWith('/api/file/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const id = pathname.slice('/api/file/'.length);
    const meta = await store.meta(id);
    if (!meta) return json(res, 404, { error: 'not-found' });

    const blob = store.blobPath(id);
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(blob);
    } catch {
      return json(res, 404, { error: 'gone' });
    }

    const inline = url.searchParams.get('inline') === '1' && isSafeInlineMime(meta.mime);
    const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`;
    res.setHeader('content-type', meta.mime || 'application/octet-stream');
    res.setHeader('content-disposition', disposition);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'none'; sandbox");
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('cache-control', 'private, max-age=3600');

    // 单区间 Range 支持（视频拖动、断点续传）
    const range = req.headers.range;
    if (range) {
      const parsed = parseByteRange(range, stat.size);
      if (!parsed) {
        res.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
        return;
      }
      const { start, end } = parsed;
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'content-length': String(end - start + 1),
      });
      if (req.method === 'HEAD') return void res.end();
      pipeStream(fs.createReadStream(blob, { start, end }), res);
      return;
    }

    res.writeHead(200, { 'content-length': String(stat.size) });
    if (req.method === 'HEAD') return void res.end();
    pipeStream(fs.createReadStream(blob), res);
    return;
  }

  /* ---------- 静态资源 ---------- */

  if (pathname.startsWith('/api/')) {
    return json(res, 404, { error: 'unknown-endpoint' });
  }

  const served = await serveStatic(pathname, res);
  if (!served) {
    // SPA 回退
    const fallback = await serveStatic('/index.html', res);
    if (!fallback) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fallbackPage());
    }
  }
}

async function serveStatic(pathname: string, res: http.ServerResponse): Promise<boolean> {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const target = path.join(WEB_DIST, rel);

  // 防止路径穿越（必须校验目录边界分隔符）
  const root = path.resolve(WEB_DIST);
  const normalized = path.resolve(target);
  if (normalized !== root && !normalized.startsWith(root + path.sep)) return false;

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(normalized);
    if (stat.isDirectory()) {
      const idx = path.join(normalized, 'index.html');
      stat = await fsp.stat(idx);
      return pipeFile(idx, stat, res, pathname);
    }
  } catch {
    return false;
  }
  return pipeFile(normalized, stat, res, pathname);
}

function pipeFile(file: string, stat: fs.Stats, res: http.ServerResponse, pathname: string): boolean {
  const ext = path.extname(file).toLowerCase();
  const type = STATIC_MIME[ext] || 'application/octet-stream';
  const immutable = pathname.startsWith('/assets/');
  res.writeHead(200, {
    'content-type': type,
    'content-length': String(stat.size),
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  pipeStream(fs.createReadStream(file), res);
  return true;
}

function pipeStream(stream: fs.ReadStream, res: http.ServerResponse): void {
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once('close', cleanup);
  stream.once('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.writeHead(500).end();
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
  stream.pipe(res);
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function json(res: http.ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

/* ────────────────────────── WebSocket ────────────────────────── */

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

for (const server of servers) {
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
}

wss.on('connection', (ws: WebSocket) => {
  ws.binaryType = 'arraybuffer';
  let joined = false;
  const deadline = setTimeout(() => {
    if (!joined) ws.close(4000, 'join-timeout');
  }, 30_000);

  ws.on('message', (raw, binary) => {
    if (binary) {
      if (raw instanceof ArrayBuffer) hub.forwardLiveFile(ws, raw);
      return;
    }
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.t) {
      case 'join': {
        const room = normalizeRoom(msg.room) || 'LOBBY';
        const incoming = msg.peer || ({} as Peer);
        const id = incoming.id || `p${Math.random().toString(36).slice(2, 9)}`;
        const peer: Peer = {
          id,
          name: String(incoming.name || '匿名').slice(0, 32),
          color: incoming.color || colorFromId(id),
          platform: String(incoming.platform || '').slice(0, 32),
          joinedAt: Date.now(),
          liveFiles: incoming.liveFiles,
          nativeFiles: incoming.nativeFiles,
          receiveLimit: incoming.receiveLimit,
        };
        const ok = hub.join(ws, room, peer);
        if (!ok) {
          clearTimeout(deadline);
          break;
        }
        joined = true;
        clearTimeout(deadline);
        console.log(`[sendshuttle] ${peer.name} 加入房间 ${room} (在线 ${hub.stats().peers})`);
        break;
      }
      case 'chat': {
        if (!joined) return;
        hub.chat(ws, msg.kind, msg.text, msg.file, msg.to);
        break;
      }
      case 'signal': {
        if (!joined) return;
        hub.signal(ws, msg.to, msg.data);
        break;
      }
      case 'typing': {
        if (!joined) return;
        hub.typing(ws, msg.on);
        break;
      }
      case 'lock': {
        if (!joined) return;
        hub.setLocked(ws, msg.locked);
        break;
      }
      case 'ping': {
        hub.markAlive(ws);
        ws.send(JSON.stringify({ t: 'pong', ts: msg.ts, serverTime: Date.now() }));
        break;
      }
      case 'leave': {
        hub.leave(ws);
        joined = false;
        break;
      }
    }
  });

  ws.on('pong', () => hub.markAlive(ws));
  ws.on('close', () => {
    clearTimeout(deadline);
    hub.leave(ws);
  });
  ws.on('error', () => {});
});

// 服务端心跳，清理死连接
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    try {
      if (!hub.checkAndMarkPending(ws)) {
        ws.terminate();
        continue;
      }
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, 20_000);
heartbeat.unref?.();

const UPLOAD_RATE_WINDOW_MS = 60_000;
const UPLOAD_RATE_MAX = 30;
const uploadRateMap = new Map<string, number[]>();

function checkUploadRateLimit(ip: string): number {
  const now = Date.now();
  const cutoff = now - UPLOAD_RATE_WINDOW_MS;
  const list = (uploadRateMap.get(ip) || []).filter((ts) => ts > cutoff);
  if (list.length >= UPLOAD_RATE_MAX) {
    uploadRateMap.set(ip, list);
    return Math.max(1, Math.ceil((list[0] + UPLOAD_RATE_WINDOW_MS - now) / 1000));
  }
  list.push(now);
  uploadRateMap.set(ip, list);
  if (uploadRateMap.size > 1000) {
    for (const [k, v] of uploadRateMap) {
      if (!v.some((ts) => ts > cutoff)) uploadRateMap.delete(k);
    }
  }
  return 0;
}

// 定期清理过期中转文件（每小时一次）
const relaySweeper = setInterval(() => {
  store.sweep(RELAY_TTL).then((n) => {
    if (n) console.log(`[sendshuttle] 定时清理过期中转文件 ${n} 个`);
  }).catch(() => {});
}, 60 * 60 * 1000);
relaySweeper.unref?.();

/* ────────────────────────── 启动 ────────────────────────── */

let advertiser: Advertiser | null = null;

async function main() {
  await store.init();
  const swept = await store.sweep(RELAY_TTL);
  if (swept) console.log(`[sendshuttle] 清理过期中转文件 ${swept} 个`);

  for (const [index, server] of servers.entries()) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, hosts[index], () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  }

  if (TAILNET_HOST) {
    console.log(`[sendshuttle] Tailscale 房间地址 ${serverOrigin(TAILNET_HOST)}`);
  } else {
    const lan = lanAddresses();
    const lines = [
      '',
      '  \x1b[36m╭─────────────────────────────────────────────╮\x1b[0m',
      '  \x1b[36m│\x1b[0m  \x1b[1mSendShuttle\x1b[0m \x1b[2m传梭\x1b[0m · 局域网快传 & 聊天       \x1b[36m│\x1b[0m',
      '  \x1b[36m╰─────────────────────────────────────────────╯\x1b[0m',
      '',
      `  \x1b[2m本机\x1b[0m     \x1b[4mhttp://localhost:${PORT}\x1b[0m`,
      ...lan.map((ip) => `  \x1b[2m局域网\x1b[0m   \x1b[4mhttp://${ip}:${PORT}\x1b[0m`),
      '',
      `  \x1b[2m数据目录\x1b[0m ${DATA_DIR}`,
      `  \x1b[2m前端产物\x1b[0m ${WEB_DIST}${existsDir(WEB_DIST) ? '' : ' \x1b[33m(未构建，先跑 npm run build)\x1b[0m'}`,
      '',
      '  \x1b[2m手机与电脑连同一个 WiFi，浏览器打开上面的局域网地址即可。\x1b[0m',
      '',
    ];
    console.log(lines.join('\n'));

    advertiser = await advertise(PORT, lan[0] || 'local');
    if (advertiser) console.log(`  \x1b[2m已广播 mDNS 服务\x1b[0m ${advertiser.serviceName}._lumen._tcp`);
  }
}

function existsDir(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function fallbackPage(): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SendShuttle 传梭</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0b1220;color:#e2e8f0;
       font:16px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif}
  .box{max-width:520px;padding:32px;border-radius:20px;background:#111c2e;border:1px solid #1e2d44}
  h1{margin:0 0 8px;font-size:24px;letter-spacing:.04em}
  code{background:#0b1220;padding:2px 8px;border-radius:6px;color:#67e8f9}
  p{color:#94a3b8}
</style></head>
<body><div class="box">
<h1>SendShuttle 传梭</h1>
<p>服务端已就绪，但前端尚未构建。</p>
<p>在项目根目录执行：</p>
<p><code>npm run build</code> 然后刷新本页；或直接 <code>npm run serve</code> 一步完成。</p>
</div></body></html>`;
}

/* ────────────────────────── 优雅退出 ────────────────────────── */

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[sendshuttle] 正在关闭…');
    advertiser?.stop();
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.close(1001, 'server-shutdown');
    setTimeout(() => process.exit(0), 2500).unref();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('[sendshuttle] 启动失败:', err);
  process.exit(1);
});
