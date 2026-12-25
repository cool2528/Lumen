/**
 * SendShuttle 传梭 · Cloudflare Workers 版本
 *
 * 职责划分：
 *   Worker       → 路由、KV 文件中转、静态资源（PWA）
 *   ChatRoom(DO) → 房间 WebSocket 广播 + WebRTC 信令 + 历史记录
 *   KV           → P2P 失败时的文件中转（免费层，无需绑卡）
 *
 * 全链路都在 Cloudflare 免费层内：Workers + Durable Objects + KV + Assets。
 * 前端代码与本地版完全一致：都访问同源的 /ws 与 /api/*。
 */
import {
  MAX_TEXT,
  validReceiveLimit,
  colorFromId,
  decodeLiveFrame,
  encodeLiveFrame,
  fileAudience,
  guessMime,
  isDataUrl,
  isLivePeerId,
  isSafeInlineMime,
  isSafeRelayUrl,
  normalizeRoom,
  parseByteRange,
  randomId,
  sanitizeChatKind,
  sanitizeFileName,
  type ChatKind,
  type ChatRecord,
  type ClientMsg,
  type FileMeta,
  type Peer,
  type ServerMsg,
  type TurnResult,
} from '@sendshuttle/shared';
import { issueManagedTurn, turnProvider, type TurnEnv } from './managedTurn';

export interface Env extends TurnEnv {
  ROOMS: DurableObjectNamespace;
  /** KV 命名空间，替代 R2。免费层单值 25 MB，做中转兜底足够。 */
  FILES: KVNamespace;
  ASSETS: Fetcher;
  RELAY_TTL: string;
  /** KV 单值上限 25 MB，前端据此限制中转体积 */
  MAX_UPLOAD: string;
}

type FileMetaKV = {
  id: string;
  name: string;
  mime: string;
  size: number;
  ts: number;
};

const HISTORY_LIMIT = 120;
/** 超过该长度的内嵌资源不写入历史，避免撑爆 DO 存储 */
const HISTORY_PAYLOAD_LIMIT = 64 * 1024;
// 普通房间号被归一化为大写字母与数字，不能选中内部额度对象。
const TURN_BROKER = 'internal:turn';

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
        const effectiveMaxUpload = Math.min(Number(env.MAX_UPLOAD || MAX_KV_VALUE), MAX_KV_VALUE);
        return json({
          app: 'Lumen', // 固定的协议标识，旧客户端通过它识别兼容服务。
          displayName: 'SendShuttle',
          version: '1.0.0',
          mode: 'cloud',
          relay: {
            ttl: Number(env.RELAY_TTL || 86400) * 1000,
            maxUpload: effectiveMaxUpload,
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
      console.error('[sendshuttle] worker error', err);
      return json({ error: 'internal-error' }, 500);
    }

    // 静态资源 / SPA
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('SendShuttle Worker 已就绪，但未绑定静态资源。请先 npm run build 再部署。', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
} satisfies ExportedHandler<Env>;

/* ══════════════════════ 文件中转（KV，免费无绑卡） ══════════════════════
 *
 * KV 每个值上限 25 MB，且只存字符串/ArrayBuffer。
 *   数据键: f:<id>        → 二进制（ArrayBuffer，int8 编码）
 *   元数据键: m:<id>      → JSON（名称 / MIME / 大小 / 时间戳）
 * 两个键都设置 expirationTtl，到期自动删除，无需手动配置生命周期。
 */

const MAX_KV_VALUE = 25 * 1024 * 1024;

async function handleUpload(request: Request, url: URL, env: Env): Promise<Response> {
  const limit = Math.min(Number(env.MAX_UPLOAD || MAX_KV_VALUE), MAX_KV_VALUE);
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared && declared > limit) return json({ error: 'payload-too-large', limit }, 413);

  const rawName = url.searchParams.get('name') || request.headers.get('x-lumen-name') || `upload-${Date.now()}`;
  const name = sanitizeFileName(rawName);
  const mime = url.searchParams.get('mime') || request.headers.get('x-lumen-mime') || guessMime(name);
  const key = `${Date.now().toString(36)}-${randomId(12)}`;

  // 流式读入并实时校验上限，防止无 Content-Length 的 chunked 请求打爆内存
  const buf = await readBodyWithLimit(request, limit);
  if (!buf) return json({ error: 'payload-too-large', limit }, 413);

  const meta: FileMetaKV = {
    id: key,
    name,
    mime,
    size: buf.byteLength,
    ts: Date.now(),
  };
  const ttl = Number(env.RELAY_TTL || 86400);

  await env.FILES.put(`f:${key}`, buf, { expirationTtl: ttl });
  await env.FILES.put(`m:${key}`, JSON.stringify(meta), { expirationTtl: ttl });

  return json({ ...meta, url: `/api/file/${key}` });
}

async function handleDownload(request: Request, key: string, env: Env): Promise<Response> {
  if (!/^[a-z0-9-]{6,64}$/.test(key)) return json({ error: 'bad-key' }, 400);

  const [data, metaRaw] = await Promise.all([
    env.FILES.get(`f:${key}`, 'arrayBuffer'),
    env.FILES.get(`m:${key}`),
  ]);
  if (!data) return json({ error: 'not-found' }, 404);

  const meta: FileMetaKV = metaRaw
    ? JSON.parse(metaRaw)
    : { id: key, name: key, mime: 'application/octet-stream', size: data.byteLength, ts: Date.now() };

  const headers = new Headers(cors());
  headers.set('content-type', meta.mime || 'application/octet-stream');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-security-policy', "default-src 'none'; sandbox");
  headers.set('accept-ranges', 'bytes');
  const inline = new URL(request.url).searchParams.get('inline') === '1' && isSafeInlineMime(meta.mime);
  headers.set(
    'content-disposition',
    `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
  );

  // KV 无原生 Range，手动切片（视频拖动 / 断点续传）
  const rangeHeader = request.headers.get('range');
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, data.byteLength);
    if (!parsed) {
      headers.set('content-range', `bytes */${data.byteLength}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = parsed;
    const slice = data.slice(start, end + 1);
    headers.set('content-range', `bytes ${start}-${end}/${data.byteLength}`);
    headers.set('content-length', String(slice.byteLength));
    return new Response(request.method === 'HEAD' ? null : slice, { status: 206, headers });
  }

  headers.set('content-length', String(data.byteLength));
  return new Response(request.method === 'HEAD' ? null : data, { status: 200, headers });
}

/* ══════════════════════════ Durable Object ══════════════════════════ */

type Attachment = Peer;

export class ChatRoom implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private seq = 0;
  private locked = false;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.state.blockConcurrencyWhile(async () => {
      const [meta, locked] = await Promise.all([
        this.state.storage.get<number>('seq'),
        this.state.storage.get<boolean>('locked'),
      ]);
      this.seq = meta || 0;
      this.locked = Boolean(locked);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/internal/turn' && request.method === 'POST' &&
        this.state.id.equals(this.env.ROOMS.idFromName(TURN_BROKER))) {
      const provider = turnProvider(this.env);
      if (!provider) return json({ error: 'unavailable' });
      const result = await issueManagedTurn(this.state.storage, provider, await request.json());
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return json({ error: 'expected-websocket' }, 400);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      // Hibernation API：休眠时不计费，连接保持
      // Hibernation 标签不随成员信息广播。仅在提供托管 TURN 时标记来源，供跨房间限频。
      const tags: string[] = [];
      if (turnProvider(this.env)) {
        const source = request.headers.get('CF-Connecting-IP') || 'unknown';
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
        tags.push(Array.from(new Uint8Array(digest, 0, 12), b => b.toString(16).padStart(2, '0')).join(''));
      }
      this.state.acceptWebSocket(server, tags);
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
    if (typeof raw !== 'string') {
      this.forwardLiveFile(ws, raw);
      return;
    }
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
        await this.onChat(me, msg.kind, msg.text, msg.file, msg.to);
        break;
      }

      case 'signal': {
        const me = this.peerOf(ws);
        if (!me || typeof msg.to !== 'string' || !msg.to || msg.to === me.id) return;
        const payload: ServerMsg = { t: 'signal', from: me.id, data: msg.data };
        this.sendTo(msg.to, payload, ws);
        break;
      }

      case 'turn-request': {
        const me = this.peerOf(ws);
        if (!me || typeof msg.requestId !== 'string' || !/^[a-z0-9]{16}$/.test(msg.requestId)) return;
        const recipients = this.peers().filter(p => p.id !== me.id).length;
        let result: TurnResult = { error: 'unavailable' };
        if (!recipients) {
          result = { error: 'offline' };
        } else if (turnProvider(this.env) && Number.isSafeInteger(msg.bytes) && msg.bytes >= 0) {
          try {
            const broker = this.env.ROOMS.get(this.env.ROOMS.idFromName(TURN_BROKER));
            const response = await broker.fetch('https://lumen.internal/internal/turn', {
              method: 'POST', body: JSON.stringify({
                client: this.state.getTags(ws)[0] || 'unknown', bytes: msg.bytes, recipients,
              }),
            });
            if (response.ok) result = await response.json<TurnResult>();
          } catch {
            // 不输出可能携带凭据的请求、响应或异常。
            console.warn('[sendshuttle] TURN broker unavailable');
          }
        }
        if (ws.readyState === WebSocket.OPEN && this.peerOf(ws)?.id === me.id) {
          safeSend(ws, { t: 'turn-result', requestId: msg.requestId, result });
        }
        break;
      }

      case 'typing': {
        const me = this.peerOf(ws);
        if (!me) return;
        this.broadcast({ t: 'typing', from: me.id, on: !!msg.on }, ws);
        break;
      }

      case 'lock': {
        const me = this.peerOf(ws);
        if (!me) return;
        const next = Boolean(msg.locked);
        if (this.locked === next) return;
        this.locked = next;
        await this.state.storage.put('locked', next);
        this.broadcast({ t: 'locked', locked: next, by: me.name });
        this.broadcast({
          t: 'chat',
          record: this.systemRecord(next ? `${me.name} 锁定了房间，新成员暂无法加入` : `${me.name} 解锁了房间`),
        });
        break;
      }

      case 'ping':
        safeSend(ws, { t: 'pong', ts: msg.ts, serverTime: Date.now() });
        break;

      case 'leave':
        await this.onLeave(ws, 1000, 'bye');
        break;
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    return this.onLeave(ws, code, reason);
  }

  webSocketError(ws: WebSocket): Promise<void> {
    return this.onLeave(ws, 1011, 'error');
  }

  private async onLeave(ws: WebSocket, code: number, reason: string): Promise<void> {
    const me = this.peerOf(ws);
    // Hibernation sockets can remain in getWebSockets() until this handler returns.
    // Clear the attachment before broadcasting so departed peers are not retained.
    try { ws.serializeAttachment(null); } catch { /* already detached */ }
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
    if (!me) return;
    this.broadcast({ t: 'chat', record: this.systemRecord(`${me.name} 离开了房间`) });
    this.broadcastPeers();
    if (this.locked && !this.peers().length) await this.unlockEmptyRoom();
  }

  private async unlockEmptyRoom(): Promise<void> {
    this.locked = false;
    await this.state.storage.put('locked', false);
  }

  /* ---------- 业务 ---------- */

  private forwardLiveFile(sender: WebSocket, raw: ArrayBuffer): void {
    const from = this.peerOf(sender);
    if (!from?.liveFiles || !isLivePeerId(from.id)) return;
    const frame = decodeLiveFrame(raw);
    if (!frame || frame.peerId === from.id) return;

    for (const socket of this.state.getWebSockets()) {
      if (socket === sender || socket.readyState !== WebSocket.OPEN) continue;
      const recipient = this.peerOf(socket);
      if (recipient?.id !== frame.peerId || !recipient.liveFiles) continue;
      try {
        socket.send(encodeLiveFrame(from.id, frame.data));
        return;
      } catch {
        break;
      }
    }
    safeSend(sender, { t: 'live-unavailable', peerId: frame.peerId });
  }

  private async onJoin(ws: WebSocket, incoming: Peer): Promise<void> {
    if (this.peerOf(ws)) return;
    if (this.locked && this.peers().length > 0) {
      safeSend(ws, { t: 'error', code: 'room-locked', message: '该房间已被锁定，暂不允许新成员加入' });
      try { ws.close(4003, 'room-locked'); } catch { /* ignore */ }
      return;
    }
    // 兼容曾经主动离房后仍保留锁的空房间。
    if (this.locked) await this.unlockEmptyRoom();
    const history = await this.history();
    if (ws.readyState !== WebSocket.OPEN) return;
    const existingIds = new Set(this.peers().map(p => p.id));
    const requested = typeof incoming?.id === 'string' && incoming.id ? incoming.id : `p${randomId(8)}`;
    let id = requested;
    while (existingIds.has(id)) id = `${requested}-${randomId(5)}`;
    const peer: Peer = {
      id,
      name: String(incoming?.name || '匿名').slice(0, 32),
      color: incoming?.color || colorFromId(id),
      platform: String(incoming?.platform || '').slice(0, 32),
      joinedAt: Date.now(),
      liveFiles: incoming?.liveFiles === true && isLivePeerId(id) ? true : undefined,
      nativeFiles: incoming?.nativeFiles === 1 ? 1 : undefined,
      receiveLimit: validReceiveLimit(incoming?.receiveLimit),
    };
    ws.serializeAttachment(peer);
    const welcome: ServerMsg = {
      t: 'welcome',
      room: 'room',
      you: peer,
      peers: this.peers(),
      history,
      serverTime: Date.now(),
      locked: this.locked,
      liveFiles: true,
      managedTurn: turnProvider(this.env)?.name,
    };
    safeSend(ws, welcome);
    // The new client must receive its capabilities before other peers can send it file frames.
    this.broadcast({ t: 'chat', record: this.systemRecord(`${peer.name} 加入了房间`) }, ws);
    this.broadcastPeers();
  }

  private async onChat(me: Peer, kind: ChatKind, text: string, file?: FileMeta, to?: string[]): Promise<void> {
    const safeFile = normalizeFile(file);
    const record: ChatRecord = {
      id: randomId(14),
      room: 'room',
      from: me.id,
      name: me.name,
      color: me.color,
      kind: sanitizeChatKind(kind),
      text: String(text ?? '').slice(0, MAX_TEXT),
      file: safeFile,
      ts: Date.now(),
      seq: ++this.seq,
    };

    const audience = fileAudience(record, to, () => this.peers().map(peer => peer.id));
    this.broadcast({ t: 'chat', record }, undefined, audience);
    if (!audience) await this.appendHistory(record);
  }

  private peers(): Peer[] {
    const out: Peer[] = [];
    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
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

  private broadcast(msg: ServerMsg, except?: WebSocket, audience?: Set<string>): void {
    const data = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (except && ws === except) continue;
      const peer = this.peerOf(ws);
      if (!peer || (audience && !audience.has(peer.id))) continue;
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
    name: sanitizeFileName(file.name),
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mime: String(file.mime || 'application/octet-stream').slice(0, 120),
    mode: file.mode === 'inline' || file.mode === 'relay' || file.mode === 'live' || file.mode === 'turn' ? file.mode : 'p2p',
    dataUrl: isDataUrl(file.dataUrl) && file.dataUrl.length < 1024 * 1024 ? file.dataUrl : undefined,
    url: isSafeRelayUrl(file.url) ? file.url : undefined,
    thumb: isDataUrl(file.thumb) && file.thumb.length < 256 * 1024 ? file.thumb : undefined,
  };
}

async function readBodyWithLimit(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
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
