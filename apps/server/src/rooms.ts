/**
 * 房间中枢 — 连接注册、广播、历史、定向信令转发
 *
 * 一个 Room = 一个可分享的 6 位房间号，房间内所有 peer 共享：
 *   · 实时聊天广播
 *   · WebRTC 信令通道（定向转发）
 *   · 在线成员列表
 */
import type { WebSocket } from 'ws';
import {
  MAX_TEXT,
  decodeLiveFrame,
  encodeLiveFrame,
  isLivePeerId,
  type ChatKind,
  type ChatRecord,
  type FileMeta,
  type Peer,
  type ServerMsg,
} from '@lumen/shared';

type Conn = {
  ws: WebSocket;
  peer: Peer;
  room: string;
  alive: boolean;
};

type Room = {
  code: string;
  peers: Map<string, Conn>;
  history: ChatRecord[];
  seq: number;
  createdAt: number;
};

const HISTORY_LIMIT = 150;
const EMPTY_ROOM_TTL = 10 * 60 * 1000;

export class RoomHub {
  private rooms = new Map<string, Room>();
  private byWs = new Map<WebSocket, Conn>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(private readonly tailnet = false) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  /* ───────────── 生命周期 ───────────── */

  join(ws: WebSocket, roomCode: string, incoming: Peer): void {
    // 同一连接重复 join 时先退出旧房间
    this.leave(ws);

    let room = this.rooms.get(roomCode);
    if (!room) {
      room = { code: roomCode, peers: new Map(), history: [], seq: 0, createdAt: Date.now() };
      this.rooms.set(roomCode, room);
    }

    // peer id 在房间内必须唯一
    let id = incoming.id;
    if (!id || room.peers.has(id)) id = `${id || 'p'}-${Math.random().toString(36).slice(2, 7)}`;

    const peer: Peer = {
      id,
      name: (incoming.name || '匿名').slice(0, 32),
      color: incoming.color || '#38bdf8',
      platform: (incoming.platform || '').slice(0, 32),
      joinedAt: Date.now(),
      liveFiles: this.tailnet && incoming.liveFiles === true && isLivePeerId(id) ? true : undefined,
    };

    const conn: Conn = { ws, peer, room: roomCode, alive: true };
    room.peers.set(id, conn);
    this.byWs.set(ws, conn);

    send(conn, {
      t: 'welcome',
      room: room.code,
      you: peer,
      peers: [...room.peers.values()].map((c) => c.peer),
      history: room.history.slice(-HISTORY_LIMIT),
      serverTime: Date.now(),
      liveFiles: this.tailnet ? true : undefined,
      tailnet: this.tailnet ? true : undefined,
    });

    // 系统提示（不进历史，避免历史记录被进出消息淹没）
    this.broadcast(roomCode, {
      t: 'chat',
      record: this.makeSystem(room, `${peer.name} 加入了房间`),
    }, id);

    this.broadcastPeers(roomCode);
  }

  leave(ws: WebSocket): void {
    const conn = this.byWs.get(ws);
    if (!conn) return;
    this.byWs.delete(ws);
    const room = this.rooms.get(conn.room);
    if (!room) return;
    room.peers.delete(conn.peer.id);
    this.broadcast(conn.room, {
      t: 'chat',
      record: this.makeSystem(room, `${conn.peer.name} 离开了房间`),
    });
    this.broadcastPeers(conn.room);
    if (room.peers.size === 0) room.history = [];
  }

  /* ───────────── 消息处理 ───────────── */

  chat(ws: WebSocket, kind: ChatKind, text: string, file?: FileMeta): ChatRecord | null {
    const conn = this.byWs.get(ws);
    if (!conn) return null;
    const room = this.rooms.get(conn.room);
    if (!room) return null;

    let safeFile: FileMeta | undefined;
    if (file && typeof file === 'object') {
      const size = Number(file.size);
      safeFile = {
        id: String(file.id || '').slice(0, 64),
        name: String(file.name || 'file').slice(0, 180),
        size: Number.isFinite(size) && size >= 0 ? size : 0,
        mime: String(file.mime || 'application/octet-stream').slice(0, 120),
        mode: file.mode === 'inline' || file.mode === 'relay' || (this.tailnet && file.mode === 'live') ? file.mode : 'p2p',
        dataUrl: typeof file.dataUrl === 'string' && file.dataUrl.length < 8 * 1024 * 1024 ? file.dataUrl : undefined,
        url: typeof file.url === 'string' ? file.url.slice(0, 512) : undefined,
        thumb: typeof file.thumb === 'string' && file.thumb.length < 256 * 1024 ? file.thumb : undefined,
      };
    }

    const record: ChatRecord = {
      id: makeId(),
      room: room.code,
      from: conn.peer.id,
      name: conn.peer.name,
      color: conn.peer.color,
      kind,
      text: String(text ?? '').slice(0, MAX_TEXT),
      file: safeFile,
      ts: Date.now(),
      seq: ++room.seq,
    };

    room.history.push(record);
    if (room.history.length > HISTORY_LIMIT) room.history.splice(0, room.history.length - HISTORY_LIMIT);

    this.broadcast(room.code, { t: 'chat', record });
    return record;
  }

  /** WebRTC offer / answer / ICE 定向转发 */
  signal(ws: WebSocket, to: string, data: unknown): boolean {
    const conn = this.byWs.get(ws);
    if (!conn) return false;
    const room = this.rooms.get(conn.room);
    if (!room) return false;
    const target = room.peers.get(to);
    if (!target) return false;
    return send(target, { t: 'signal', from: conn.peer.id, data });
  }

  forwardLiveFile(ws: WebSocket, raw: ArrayBuffer): void {
    const from = this.byWs.get(ws);
    if (!from?.peer.liveFiles) return;
    const frame = decodeLiveFrame(raw);
    if (!frame || frame.peerId === from.peer.id) return;
    const target = this.rooms.get(from.room)?.peers.get(frame.peerId);
    try {
      if (target?.peer.liveFiles && send(target, encodeLiveFrame(from.peer.id, frame.data))) return;
    } catch {
      return;
    }
    send(from, { t: 'live-unavailable', peerId: frame.peerId });
  }

  typing(ws: WebSocket, on: boolean): void {
    const conn = this.byWs.get(ws);
    if (!conn) return;
    this.broadcast(conn.room, { t: 'typing', from: conn.peer.id, on: !!on }, conn.peer.id);
  }

  markAlive(ws: WebSocket): void {
    const conn = this.byWs.get(ws);
    if (conn) conn.alive = true;
  }

  get(ws: WebSocket): Conn | undefined {
    return this.byWs.get(ws);
  }

  stats() {
    let peers = 0;
    for (const r of this.rooms.values()) peers += r.peers.size;
    return { rooms: this.rooms.size, peers };
  }

  /* ───────────── 内部 ───────────── */

  private broadcast(roomCode: string, msg: ServerMsg, exceptPeerId?: string): void {
    const room = this.rooms.get(roomCode);
    if (!room) return;
    for (const conn of room.peers.values()) {
      if (conn.peer.id === exceptPeerId) continue;
      send(conn, msg);
    }
  }

  private broadcastPeers(roomCode: string): void {
    const room = this.rooms.get(roomCode);
    if (!room) return;
    const msg: ServerMsg = { t: 'peers', peers: [...room.peers.values()].map((c) => c.peer) };
    for (const conn of room.peers.values()) send(conn, msg);
  }

  private makeSystem(room: Room, text: string): ChatRecord {
    return {
      id: makeId(),
      room: room.code,
      from: 'system',
      name: 'system',
      color: '#64748b',
      kind: 'system',
      text,
      ts: Date.now(),
    };
  }

  private sweep(): void {
    const now = Date.now();
    for (const [code, room] of this.rooms) {
      if (room.peers.size === 0 && now - room.createdAt > EMPTY_ROOM_TTL) {
        this.rooms.delete(code);
      }
    }
  }
}

function send(conn: Conn, msg: ServerMsg | ArrayBuffer): boolean {
  try {
    if (conn.ws.readyState === 1) {
      conn.ws.send(msg instanceof ArrayBuffer ? msg : JSON.stringify(msg));
      return true;
    }
  } catch {
    /* 连接已断，忽略 */
  }
  return false;
}

function makeId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
