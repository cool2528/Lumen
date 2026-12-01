/**
 * WebRTC P2P 文件通道
 *
 * 特性：
 *   · 每个对端一条 RTCPeerConnection，角色由 peerId 字典序决定（避免 glare）
 *   · 通过信令通道交换 offer / answer / ICE，走已有的 WebSocket
 *   · DataChannel 分片（16 KB）+ 背压控制，千兆局域网可跑满链路
 *   · 接收端按序组装成 Blob，完成后可直接下载 / 预览
 *   · 任何异常都会让调用方回退到「服务端中转」
 */
import { CHUNK_SIZE } from '@lumen/shared';

export type SignalData =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'ice'; candidate: RTCIceCandidateInit };

export type IncomingMeta = { id: string; name: string; size: number; mime: string };

export type RtcHooks = {
  sendSignal: (to: string, data: SignalData) => void;
  onIncomingStart: (from: string, meta: IncomingMeta) => void;
  onIncomingProgress: (from: string, id: string, received: number, total: number) => void;
  onIncomingDone: (from: string, meta: IncomingMeta, blob: Blob) => void;
  onIncomingError: (from: string, id: string, reason: string) => void;
  onLinkState: (peerId: string, state: 'connecting' | 'open' | 'closed') => void;
};

type Task = {
  id: string;
  file: File;
  onProgress?: (sent: number, total: number) => void;
};

type Recv = { meta: IncomingMeta; chunks: BlobPart[]; received: number };

type Link = {
  peerId: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  isOfferer: boolean;
  opened: boolean;
  closed: boolean;
  pendingOpen: Set<(ok: boolean) => void>;
  queue: Task[];
  pumping: boolean;
  recv: Recv | null;
};

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  // 对称 NAT 场景可在部署时补充 TURN：
  // { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' },
];

export const rtcSupported = typeof RTCPeerConnection !== 'undefined';

const DC_LABEL = 'lumen-file';
const HIGH_WATER = 8 * 1024 * 1024;

export class RtcManager {
  private myId: string;
  private readonly hooks: RtcHooks;
  private links = new Map<string, Link>();

  constructor(myId: string, hooks: RtcHooks) {
    this.myId = myId;
    this.hooks = hooks;
  }

  setMyId(id: string): void {
    if (this.myId === id) return;
    this.myId = id;
    // 身份变化后既有链路的 offerer 角色可能失效，全部重建
    this.destroyAll();
  }

  /** 该 peer 是否已建立可用直连 */
  isOpen(peerId: string): boolean {
    const link = this.links.get(peerId);
    return !!link && link.opened && link.dc?.readyState === 'open';
  }

  /** 拿到（必要时创建）与某对端的链路 */
  private ensure(peerId: string): Link | null {
    if (!rtcSupported || !peerId || peerId === this.myId) return null;
    const existing = this.links.get(peerId);
    if (existing && !existing.closed) return existing;

    const isOfferer = this.myId < peerId;
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: 'max-bundle' });
    const link: Link = {
      peerId,
      pc,
      dc: null,
      isOfferer,
      opened: false,
      closed: false,
      pendingOpen: new Set(),
      queue: [],
      pumping: false,
      recv: null,
    };
    this.links.set(peerId, link);
    this.hooks.onLinkState(peerId, 'connecting');

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.hooks.sendSignal(peerId, { kind: 'ice', candidate: ev.candidate.toJSON() });
      }
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'failed') this.destroy(peerId);
      else if (st === 'disconnected') {
        // 给 ICE 一点自救时间，8 秒后仍断开则回收
        setTimeout(() => {
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            this.destroy(peerId);
          }
        }, 8000);
      }
    };

    pc.ondatachannel = (ev) => this.bindChannel(link, ev.channel);

    if (isOfferer) {
      this.bindChannel(link, pc.createDataChannel(DC_LABEL, { ordered: true }));
      this.makeOffer(link);
    }

    return link;
  }

  private async makeOffer(link: Link): Promise<void> {
    try {
      const offer = await link.pc.createOffer();
      await link.pc.setLocalDescription(offer);
      this.hooks.sendSignal(link.peerId, { kind: 'offer', sdp: offer.sdp || '' });
    } catch {
      this.destroy(link.peerId);
    }
  }

  private bindChannel(link: Link, dc: RTCDataChannel): void {
    link.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = HIGH_WATER / 2;

    dc.onopen = () => {
      link.opened = true;
      this.hooks.onLinkState(link.peerId, 'open');
      for (const resolve of link.pendingOpen) resolve(true);
      link.pendingOpen.clear();
      void this.pump(link);
    };

    dc.onclose = () => {
      link.opened = false;
      this.hooks.onLinkState(link.peerId, 'closed');
      for (const resolve of link.pendingOpen) resolve(false);
      link.pendingOpen.clear();
    };

    dc.onerror = () => {
      for (const resolve of link.pendingOpen) resolve(false);
      link.pendingOpen.clear();
    };

    dc.onmessage = (ev) => this.onChannelMessage(link, ev);
  }

  private onChannelMessage(link: Link, ev: MessageEvent): void {
    if (typeof ev.data === 'string') {
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg?.k === 'meta') {
        const meta: IncomingMeta = {
          id: String(msg.id || ''),
          name: String(msg.name || 'file'),
          size: Number(msg.size) || 0,
          mime: String(msg.mime || 'application/octet-stream'),
        };
        link.recv = { meta, chunks: [], received: 0 };
        this.hooks.onIncomingStart(link.peerId, meta);
      } else if (msg?.k === 'done' && link.recv) {
        const { meta, chunks, received } = link.recv;
        link.recv = null;
        if (received !== meta.size && meta.size > 0) {
          this.hooks.onIncomingError(link.peerId, meta.id, '数据不完整');
          return;
        }
        const blob = new Blob(chunks, { type: meta.mime });
        this.hooks.onIncomingDone(link.peerId, meta, blob);
      }
      return;
    }

    // 二进制分片
    const recv = link.recv;
    if (!recv) return;
    const buf = ev.data as ArrayBuffer;
    recv.chunks.push(buf);
    recv.received += buf.byteLength;
    this.hooks.onIncomingProgress(link.peerId, recv.meta.id, recv.received, recv.meta.size);
  }

  /** 处理来自信令通道的 SDP / ICE */
  async handleSignal(from: string, data: SignalData): Promise<void> {
    if (!rtcSupported || !data) return;
    const link = this.ensure(from);
    if (!link) return;

    try {
      if (data.kind === 'offer') {
        // 角色冲突兜底：对方发 offer 说明它自认 offerer
        await link.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
        const answer = await link.pc.createAnswer();
        await link.pc.setLocalDescription(answer);
        this.hooks.sendSignal(from, { kind: 'answer', sdp: answer.sdp || '' });
      } else if (data.kind === 'answer') {
        if (link.pc.signalingState === 'have-local-offer') {
          await link.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        }
      } else if (data.kind === 'ice') {
        await link.pc.addIceCandidate(data.candidate).catch(() => {});
      }
    } catch {
      /* 协商失败由超时机制兜底 */
    }
  }

  /** 等待链路可用；超时返回 false（调用方据此回退中转） */
  waitOpen(peerId: string, timeoutMs: number): Promise<boolean> {
    const link = this.ensure(peerId);
    if (!link) return Promise.resolve(false);
    if (link.opened) return Promise.resolve(true);

    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        link.pendingOpen.delete(done);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      link.pendingOpen.add(done);
    });
  }

  /** 把文件排进该对端的发送队列 */
  enqueue(peerId: string, id: string, file: File, onProgress?: (s: number, t: number) => void): void {
    const link = this.ensure(peerId);
    if (!link) return;
    link.queue.push({ id, file, onProgress });
    if (link.opened) void this.pump(link);
  }

  private async pump(link: Link): Promise<void> {
    if (link.pumping) return;
    link.pumping = true;
    try {
      while (link.queue.length && link.dc?.readyState === 'open') {
        const task = link.queue.shift()!;
        try {
          await this.sendOne(link, task);
        } catch (err) {
          // 单个文件失败不阻塞后续
          console.warn('[lumen] p2p send failed', err);
        }
      }
    } finally {
      link.pumping = false;
    }
  }

  private async sendOne(link: Link, task: Task): Promise<void> {
    const dc = link.dc;
    if (!dc || dc.readyState !== 'open') throw new Error('link-closed');

    dc.send(
      JSON.stringify({
        k: 'meta',
        id: task.id,
        name: task.file.name,
        size: task.file.size,
        mime: task.file.type || 'application/octet-stream',
      }),
    );

    let sent = 0;
    const total = task.file.size;
    const stream = task.file.stream();
    const reader = stream.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);

        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
          const slice = bytes.subarray(offset, Math.min(offset + CHUNK_SIZE, bytes.byteLength));
          await this.drain(dc);
          dc.send(slice);
          sent += slice.byteLength;
          task.onProgress?.(sent, total);
        }
      }
    } finally {
      reader.releaseLock?.();
    }

    dc.send(JSON.stringify({ k: 'done', id: task.id, size: total }));
    task.onProgress?.(total, total);
  }

  private drain(dc: RTCDataChannel): Promise<void> {
    if (dc.readyState !== 'open' || dc.bufferedAmount < HIGH_WATER) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (dc.readyState !== 'open' || dc.bufferedAmount < HIGH_WATER / 2) {
          clearInterval(timer);
          resolve();
        }
      }, 12);
    });
  }

  destroy(peerId: string): void {
    const link = this.links.get(peerId);
    if (!link) return;
    link.closed = true;
    this.links.delete(peerId);
    link.recv = null;
    link.queue.length = 0;
    try {
      link.dc?.close();
    } catch {
      /* ignore */
    }
    try {
      link.pc.close();
    } catch {
      /* ignore */
    }
    for (const resolve of link.pendingOpen) resolve(false);
    link.pendingOpen.clear();
    this.hooks.onLinkState(peerId, 'closed');
  }

  destroyAll(): void {
    for (const id of [...this.links.keys()]) this.destroy(id);
  }
}
