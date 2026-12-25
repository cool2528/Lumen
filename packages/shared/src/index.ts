/**
 * @sendshuttle/shared — SendShuttle 传梭 通信协议与公共类型
 *
 * 同一份协议同时被三端使用：
 *   - apps/server  (Node / 局域网直连服务端)
 *   - apps/worker  (Cloudflare Workers + Durable Objects)
 *   - apps/web     (浏览器 / PWA / Electron 渲染进程)
 */

export { LIVE_CHUNK_SIZE, decodeLiveFrame, encodeLiveFrame, isLivePeerId } from './live-frame';

/* ─────────────────────────── 常量 ─────────────────────────── */

/** 用户明确选择在聊天中内嵌图片时的大小上限 */
export const INLINE_LIMIT = 512 * 1024; // 512 KB

/** 没有桌面落盘能力的接收端使用内存组装文件。 */
export const BROWSER_RECEIVE_LIMIT = 200 * 1024 * 1024;

export function validReceiveLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** WebRTC DataChannel 分片大小（16 KB 在大多数 MTU 下表现最优） */
export const CHUNK_SIZE = 16 * 1024;

/** P2P 建链超时，其他传输方式由用户选择 */
export const P2P_TIMEOUT = 12_000;

/** 中转文件默认有效期（毫秒） */
export const RELAY_TTL = 24 * 60 * 60 * 1000; // 24h

/** 心跳间隔 */
export const HEARTBEAT = 20_000;

/** 单条聊天消息最大文本长度 */
export const MAX_TEXT = 8_000;

/** 本地服务端单次中转上传上限；云端 KV 的单值上限为 25 MiB。 */
export const MAX_UPLOAD = 200 * 1024 * 1024;

/** 房间号字符集 */
export const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* ─────────────────────────── 类型 ─────────────────────────── */

export type FileMeta = {
  /** 传输标识，发送方生成，接收方以此关联进度 */
  id: string;
  name: string;
  size: number;
  mime: string;
  /** turn 为手选 WebRTC 中继，live 走房间 WebSocket，relay 使用服务端存储。 */
  mode: 'inline' | 'p2p' | 'turn' | 'relay' | 'live';
  /** mode === 'inline' 时为 data URL */
  dataUrl?: string;
  /** mode === 'relay' 时的下载路径（相对服务端根） */
  url?: string;
  /** 缩略图 data URL（图片可选） */
  thumb?: string;
};

export type Peer = {
  id: string;
  name: string;
  color: string;
  /** 客户端声明的平台，用于 UI 标识 */
  platform?: string;
  liveFiles?: true;
  /** 仅声明可尝试通过外部信令配对，传输前仍需两端核对安全码。 */
  nativeFiles?: 1;
  /** 仅用于发送前提示。未声明时由接收方按原有协议校验。 */
  receiveLimit?: number;
  joinedAt: number;
};

export type ChatKind = 'text' | 'image' | 'file' | 'system';

/** 只在发起请求的房间连接上返回，不能作为聊天记录或信令广播。 */
export type TurnResult =
  | { server: { urls: string[]; username: string; credential: string }; ttl: number }
  | { error: 'offline' | 'rate' | 'quota' | 'unavailable' | 'config' };

/* 客户端 → 服务端 */
export type ClientMsg =
  | { t: 'join'; room: string; peer: Peer }
  | { t: 'chat'; kind: ChatKind; text: string; file?: FileMeta; to?: string[] }
  | { t: 'signal'; to: string; data: unknown }
  | { t: 'turn-request'; requestId: string; bytes: number }
  | { t: 'typing'; on: boolean }
  | { t: 'lock'; locked: boolean }
  | { t: 'ping'; ts: number }
  | { t: 'leave' };

/* 服务端 → 客户端 */
export type ServerMsg =
  | { t: 'welcome'; room: string; you: Peer; peers: Peer[]; history: ChatRecord[]; serverTime: number; locked?: boolean; liveFiles?: true; tailnet?: true; managedTurn?: 'rstream' }
  | { t: 'turn-result'; requestId: string; result: TurnResult }
  | { t: 'peers'; peers: Peer[] }
  | { t: 'locked'; locked: boolean; by?: string }
  | { t: 'chat'; record: ChatRecord }
  | { t: 'signal'; from: string; data: unknown }
  | { t: 'typing'; from: string; on: boolean }
  | { t: 'pong'; ts: number; serverTime: number }
  | { t: 'live-unavailable'; peerId: string }
  | { t: 'error'; code: string; message: string };

export type ChatRecord = {
  id: string;
  room: string;
  from: string;
  name: string;
  color: string;
  kind: ChatKind;
  text: string;
  file?: FileMeta;
  ts: number;
  /** 服务端回执标记，便于客户端确认送达 */
  seq?: number;
};

/* ─────────────────────────── 工具 ─────────────────────────── */

/** 实时文件卡片与文件本身使用同一批收件人。旧客户端不带名单，仍按房间消息处理。 */
export function fileAudience(record: ChatRecord, to: unknown, online: () => Iterable<string>): Set<string> | undefined {
  const mode = record.file?.mode;
  if (to === undefined || record.kind !== 'file' || (mode !== 'p2p' && mode !== 'turn' && mode !== 'live')) return;
  const ids = new Set([record.from]);
  // 只保留当前房间成员。显式提供的空名单或无效名单不能退回全房间广播。
  if (Array.isArray(to) && to.length) {
    const members = new Set(online());
    for (const id of to) if (typeof id === 'string' && members.has(id)) ids.add(id);
  }
  return ids;
}

const ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';

export function randomId(len = 16): string {
  const bytes = new Uint8Array(len);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < len; i++) out += ID_CHARS[bytes[i] % ID_CHARS.length];
  return out;
}

/** 生成 6 位可口头传达的房间号（去掉了易混淆的 0/O/1/I） */
export function randomRoomCode(len = 6): string {
  const bytes = new Uint8Array(len);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < len; i++) out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  return out;
}

/** 房间号归一化：大写、去空格、去分隔符 */
export function normalizeRoom(raw: string): string {
  return (raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 24);
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const v = n / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 由 peerId 派生稳定的头像色 */
export function colorFromId(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  const palette = [
    '#38bdf8', '#22d3ee', '#34d399', '#a3e635',
    '#fbbf24', '#fb923c', '#f472b6', '#a78bfa',
    '#60a5fa', '#2dd4bf', '#facc15', '#f87171',
  ];
  return palette[h % palette.length];
}

export function isDataUrl(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('data:');
}

export function isSafeRelayUrl(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('/api/file/') && v.length <= 512;
}

export function sanitizeChatKind(kind: unknown): Exclude<ChatKind, 'system'> {
  if (kind === 'image' || kind === 'file') return kind;
  return 'text';
}

export function sanitizeFileName(name: string): string {
  const raw = String(name || 'file').replace(/\\/g, '/');
  const base = raw.split('/').pop() || 'file';
  const cleaned = base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  return cleaned.slice(0, 180);
}

const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/mp4',
  'application/pdf',
  'text/plain',
]);

/** 仅允许不可执行脚本的 MIME 内联展示，防止存储型 XSS */
export function isSafeInlineMime(mime: string): boolean {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  return SAFE_INLINE_MIMES.has(base);
}

/** 解析单个 HTTP Byte Range（支持 bytes=start-end、bytes=start-、bytes=-suffix） */
export function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  if (!Number.isFinite(size) || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return null;

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
    return null;
  }
  return { start, end };
}

/** 图片类消息判定 */
export function isImageMime(mime: string): boolean {
  return /^image\//i.test(mime || '');
}

/** 从文件扩展名猜测 MIME（服务端兜底用） */
export function guessMime(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
    pdf: 'application/pdf', zip: 'application/zip', rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed', gz: 'application/gzip', tar: 'application/x-tar',
    txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8',
    json: 'application/json', csv: 'text/csv; charset=utf-8',
    html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8', ts: 'text/typescript; charset=utf-8',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    exe: 'application/vnd.microsoft.portable-executable', apk: 'application/vnd.android.package-archive',
    dmg: 'application/x-apple-diskimage', iso: 'application/x-iso9660-image',
  };
  return map[ext] || 'application/octet-stream';
}

export const PROTOCOL_VERSION = 1;
