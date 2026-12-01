/**
 * Lumen 流明 · Cloudflare Workers 版本
 *
 * 职责划分：
 *   Worker       → 路由、R2 文件中转、静态资源（PWA）
 *   ChatRoom(DO) → 房间 WebSocket 广播 + WebRTC 信令 + 历史记录
 *   R2           → P2P 失败时的文件中转，零出站流量费
 *
 * 前端代码与本地版完全一致：都访问同源的 /ws 与 /api/*。
 */
import {
  MAX_TEXT,
  colorFromId,
  guessMime,
  normalizeRoom,
  randomId,
  type ChatKind,
  type ChatRecord,
  type ClientMsg,
  type FileMeta,
  type Peer,
  type ServerMsg,
} from '@lumen/shared';

export interface Env {
  ROOMS: DurableObjectNamespace;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  RELAY_TTL: string;
  MAX_UPLOAD: string;
}

const HISTORY_LIMIT = 120;
/** 超过该长度的内嵌资源不写入历史，避免撑爆 DO 存储 */
const HISTORY_PAYLOAD_LIMIT = 64 * 1024;

/* ══════════════════════════ Worker 入口 ══════════════════════════ */

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors() });
    }

    try {
      if (path === '/ws') {
        const room = normalizeRoom(url.searchParams.get('room') || 'LOBBY') || 'LOBBY';
        const id = env.ROOMS.idFromName(room);
        const stub = env.ROOMS.get(id);
        const inner = new URL(request.url);
        inner.pathname = '/ws';
        inner.searchParams.set('room', room);
        return await stub.fetch(new Request(inner.toString(), request));
      }

      if (path === '/api/health') {
        return json({ ok: true, mode: 'cloud', ts: Date.now() });
      }

      if (path === '/api/info') {
        return json({
          app: 'Lumen',
          version: '1.0.0',
          mode: 'cloud',
          relay: {
            ttl: Number(env.RELAY_TTL || 86400) * 1000,
            maxUpload: Number(env.MAX_UPLOAD || 100 * 1024 * 1024),
          },
          serverTime: Date.now(),
        });
      }

      if (path === '/api/upload' && request.method === 'POST') {
        return await handleUpload(request, url, env);
      }

      if (path.startsWith('/api/file/') && (request.method === 'GET' || request.method === 'HEAD')) {
        return await handleDownload(request, path.slice('/api/file/'.length), env);
      }

      if (path.startsWith('/api/')) return json({ error: 'unknown-endpoint' }, 404);
    } catch (err) {
      console.error('[lumen] worker error', err);
      return json({ error: 'internal-error' }, 500);
    }

    // 静态资源 / SPA
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Lumen Worker 已就绪，但未绑定静态资源。请先 npm run build 再部署。', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
} satisfies ExportedHandler<Env>;

/* ══════════════════════ 文件中转（R2） ══════════════════════ */

async function handleUpload(request: Request, url: URL, env: Env): Promise<Response> {
  const limit = Number(env.MAX_UPLOAD || 100 * 1024 * 1024);
  const len = Number(request.headers.get('content-length') || 0);
  if (len && len > limit) return json({ error: 'payload-too-large', limit }, 413);

  const name = url.searchParams.get('name') || `upload-${Date.now()}`;
  const mime = url.searchParams.get('mime') || guessMime(name);
  const key = `${Date.now().toString(36)}-${randomId(12)}`;

  await env.FILES.put(key, request.body, {
    httpMetadata: { contentType: mime, cacheControl: 'private, max-age=3600' },
    customMetadata: { name: encodeURIComponent(name) },
  });

  return json({ id: key, name, size: len, mime, url: `/api/file/${key}`, ts: Date.now() });
}

async function handleDownload(request: Request, key: string, env: Env): Promise<Response> {
  if (!/^[a-z0-9-]{6,64}$/.test(key)) return json({ error: 'bad-key' }, 400);

  const rangeHeader = request.headers.get('range');
  const obj = await env.FILES.get(key, rangeHeader ? { range: request.headers } : undefined);
  if (!obj) return json({ error: 'not-found' }, 404);

  const headers = new Headers(cors());
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');

  const storedName = obj.customMetadata?.name
    ? decodeURIComponent(obj.customMetadata.name)
    : key;
  const inline = new URL(request.url).searchParams.get('inline') === '1';
  headers.set(
    'content-disposition',
    `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(storedName)}`,
  );

  const range = (obj as R2ObjectBody & { range?: { offset: number; length: number } }).range;
  if (range) {
    headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${obj.size}`);
    headers.set('content-length', String(range.length));
    return new Response(request.method === 'HEAD' ? null : obj.body, { status: 206, headers });
  }

  headers.set('content-length', String(obj.size));
  return new Response(request.method === 'HEAD' ? null : obj.body, { status: 200, headers });
}

/* ══════════════════════════ Durable Object ══════════════════════════ */

type Attachment = Peer;

export class ChatRoom implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private seq = 0;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.state.blockConcurrencyWhile(async () => {
      const meta = await this.state.storage.get<number>('seq');
      this.seq = meta || 0;
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return json({ error: 'expected-websocket' }, 400);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      // Hibernation API：休眠时不计费，连接保持
      this.state.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/history') {
      return json(await this.history());
    }

    if (url.pathname === '/stats') {
      return json({ peers: this.state.getWebSockets().length });
    }

    return json({ error: 'not-found' }, 404);
  }

  /* ---------- Hibernation 回调 ---------- */

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== 'string') return;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.t) {
      case 'join':
        await this.onJoin(ws, msg.peer);
        break;

      case 'chat': {
        const me = this.peerOf(ws);
        if (!me) return;
        await this.onChat(me, msg.kind, msg.text, msg.file);
        break;
      }

      case 'signal': {
        const me = this.peerOf(ws);
        if (!me || !msg.to) return;
        const payload: ServerMsg = { t: 'signal', from: me.id, data: msg.data };
        this.sendTo(msg.to, payload, ws);
        break;
      }

      case 'typing': {
        const me = this.peerOf(ws);
        if (!me) return;
        this.broadcast({ t: 'typing', from: me.id, on: !!msg.on }, ws);
        break;
      }

      case 'ping':
        safeSend(ws, { t: 'pong', ts: msg.ts, serverTime: Date.now() });
        break;

      case 'leave':
        await this.onLeave(ws);
        break;
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const me = this.peerOf(ws);
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
    if (!me) return;
    this.broadcast({ t: 'chat', record: this.systemRecord(`${me.name} 离开了房间`) });
    this.broadcastPeers();
  }

  webSocketError(ws: WebSocket): void {
    try {
      ws.close(1011, 'error');
    } catch {
      /* ignore */
    }
  }

  /* ---------- 业务 ---------- */

  private async onJoin(ws: WebSocket, incoming: Peer): Promise<void> {
    const id = incoming?.id || `p${randomId(8)}`;
    const peer: Peer = {
      id,
      name: String(incoming?.name || '匿名').slice(0, 32),
      color: incoming?.color || colorFromId(id),
      platform: String(incoming?.platform || '').slice(0, 32),
      joinedAt: Date.now(),
    };
    ws.serializeAttachment(peer);

    this.broadcast({ t: 'chat', record: this.systemRecord(`${peer.name} 加入了房间`) }, ws);
    this.broadcastPeers();

    const welcome: ServerMsg = {
      t: 'welcome',
      room: 'room',
      you: peer,
      peers: this.peers(),
      history: await this.history(),
      serverTime: Date.now(),
    };
    safeSend(ws, welcome);
  }

  private async onLeave(ws: WebSocket): Promise<void> {
    const me = this.peerOf(ws);
    try {
      ws.close(1000, 'bye');
    } catch {
      /* ignore */
    }
    if (me) this.broadcast({ t: 'chat', record: this.systemRecord(`${me.name} 离开了房间`) });
    this.broadcastPeers();
  }

  private async onChat(me: Peer, kind: ChatKind, text: string, file?: FileMeta): Promise<void> {
    const safeFile = normalizeFile(file);
    const record: ChatRecord = {
      id: randomId(14),
      room: 'room',
      from: me.id,
      name: me.name,
      color: me.color,
      kind,
      text: String(text ?? '').slice(0, MAX_TEXT),
      file: safeFile,
      ts: Date.now(),
      seq: ++this.seq,
    };

    this.broadcast({ t: 'chat', record });
    await this.appendHistory(record);
  }

  private peers(): Peer[] {
    const out: Peer[] = [];
    for (const ws of this.state.getWebSockets()) {
      const p = this.peerOf(ws);
      if (p) out.push(p);
    }
    return out.sort((a, b) => a.joinedAt - b.joinedAt);
  }

  private peerOf(ws: WebSocket): Peer | null {
    try {
      return (ws.deserializeAttachment() as Attachment) || null;
    } catch {
      return null;
    }
  }

  private broadcast(msg: ServerMsg, except?: WebSocket): void {
    const data = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (except && ws === except) continue;
      try {
        ws.send(data);
      } catch {
        /* 断链忽略 */
      }
    }
  }

  private broadcastPeers(): void {
    this.broadcast({ t: 'peers', peers: this.peers() });
  }

  private sendTo(peerId: string, msg: ServerMsg, except?: WebSocket): void {
    for (const ws of this.state.getWebSockets()) {
      if (except && ws === except) continue;
      const p = this.peerOf(ws);
      if (p && p.id === peerId) safeSend(ws, msg);
    }
  }

  private systemRecord(text: string): ChatRecord {
    return {
      id: randomId(12),
      room: 'room',
      from: 'system',
      name: 'system',
      color: '#64748b',
      kind: 'system',
      text,
      ts: Date.now(),
    };
  }

  private async history(): Promise<ChatRecord[]> {
    return (await this.state.storage.get<ChatRecord[]>('history')) || [];
  }

  private async appendHistory(record: ChatRecord): Promise<void> {
    const list = await this.history();
    const compact: ChatRecord = {
      ...record,
      file: record.file ? compactFile(record.file) : undefined,
    };
    list.push(compact);
    const trimmed = list.slice(-HISTORY_LIMIT);
    await this.state.storage.put('history', trimmed);
    await this.state.storage.put('seq', this.seq);
  }
}

/* ══════════════════════════ 工具 ══════════════════════════ */

function normalizeFile(file?: FileMeta): FileMeta | undefined {
  if (!file || typeof file !== 'object') return undefined;
  const size = Number(file.size);
  return {
    id: String(file.id || '').slice(0, 64),
    name: String(file.name || 'file').slice(0, 180),
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mime: String(file.mime || 'application/octet-stream').slice(0, 120),
    mode: file.mode === 'inline' || file.mode === 'relay' ? file.mode : 'p2p',
    dataUrl: typeof file.dataUrl === 'string' ? file.dataUrl : undefined,
    url: typeof file.url === 'string' ? file.url.slice(0, 512) : undefined,
    thumb: typeof file.thumb === 'string' ? file.thumb : undefined,
  };
}

/** 历史记录里剥离大体积内嵌内容，只留元信息 */
function compactFile(file: FileMeta): FileMeta {
  const out: FileMeta = { ...file };
  if (out.dataUrl && out.dataUrl.length > HISTORY_PAYLOAD_LIMIT) out.dataUrl = undefined;
  if (out.thumb && out.thumb.length > HISTORY_PAYLOAD_LIMIT) out.thumb = undefined;
  return out;
}

function safeSend(ws: WebSocket, msg: ServerMsg): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* ignore */
  }
}

function cors(): HeadersInit {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-lumen-name, x-lumen-mime',
    'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
    'access-control-expose-headers': 'content-disposition, content-length, content-range, accept-ranges',
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...cors() },
  });
}
