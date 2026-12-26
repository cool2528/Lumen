/**
 * WebRTC P2P 文件通道
 *
 * 特性：
 *   · 每个对端一条直连，角色由 peerId 字典序决定。手选 TURN 时单独建立一次性连接
 *   · 通过信令通道交换 offer / answer / ICE，走已有的 WebSocket
 *   · DataChannel 分片（16 KB）+ 累计确认和背压控制
 *   · 新版桌面端按块写入磁盘；浏览器端按块接收并组装 Blob
 *   · 连接中断时通知调用方，由调用方决定是否重试或中转
 */
import { CHUNK_SIZE, LIVE_CHUNK_SIZE, encodeLiveFrame, randomId } from '@sendshuttle/shared';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { addressScope, diagnostic, failureKind, observeRtc } from './diagnostics';
import { adjacentMapping } from './iceMapping';
import { rtcPorts } from './rtcPorts';
import { DESKTOP_CONNECTION, ROOM_MODE } from './env';
import { sourceStream, type SendFile } from './fileSource';
import { DIRECT_ACK, FLOW_WINDOW, TURN_ACK, FlowWindow } from './flowWindow';
import type { NativeSignal } from './nativeTransport';

export type RtcSignal = { generation?: string } & (
  | { kind: 'start' }
  | { kind: 'reset' }
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'ice'; candidate: RTCIceCandidateInit });

type TurnAttempt = { fileId: string; session: string; sender: boolean };
export type SignalData =
  | RtcSignal
  | NativeSignal
  | { kind: 'turn'; fileId: string; session: string; data: RtcSignal }
  | { kind: 'native-offer'; code: string }
  | { kind: 'native-answer'; code: string };

export type IncomingMeta = { id: string; name: string; size: number; mime: string };
export type StreamMode = 'p2p' | 'live' | 'turn';

export type IncomingWriter = {
  write: (data: ArrayBuffer) => Promise<void>;
  finish: (expected?: string) => Promise<{ blob?: Blob; onDisk: boolean; diskToken?: string }>;
  abort: (discard?: boolean) => Promise<void>;
  verifies?: boolean;
  prefixSha256?: string;
  restart?: () => Promise<void>;
  /** 可选断点续传起始字节偏移（已落盘的字节数） */
  resumeOffset?: number;
};

/**
 * WebRTC 和原生通道共用的链路信息。浏览器的可选字段来自选中的 candidate-pair。
 */
export type LinkDetailInfo = {
  engine?: 'webrtc' | 'native' | 'native-rtc' | 'native-quic' | 'easytier' | 'tailscale' | 'akkio' | 'room';
  pairType?: 'direct' | 'relay' | 'predicted' | 'manual';
  assisted?: boolean;
  candidateType?: string;
  remoteCandidateType?: string;
  protocol?: string;
  localPort?: number;
  remotePort?: number;
  rttMs?: number;
  family?: number;
  bytesSent?: number;
  bytesReceived?: number;
  natProfile?: string;
};

export type RtcHooks = {
  sendSignal: (to: string, data: SignalData) => boolean;
  onIncomingStart: (from: string, meta: IncomingMeta, flow: boolean, mode: StreamMode, integrity: boolean) => Promise<IncomingWriter>;
  onIncomingProgress: (from: string, id: string, received: number, total: number) => void;
  onIncomingPause?: (from: string, id: string, paused: boolean) => void;
  onIncomingDone: (from: string, meta: IncomingMeta, result: { blob?: Blob; onDisk: boolean; diskToken?: string }) => void;
  onIncomingError: (from: string, id: string, reason: string, senderCancelled?: boolean) => void;
  onLinkState: (peerId: string, state: 'connecting' | 'open' | 'closed') => void;
  onLinkDetail?: (peerId: string, detail: LinkDetailInfo) => void;
  onTurnState?: (session: string, peerId: string, open: boolean) => void;
};

type Task = {
  id: string;
  file: SendFile;
  paused?: boolean;
  onProgress?: (sent: number, total: number) => void;
  onError?: (reason: string) => void;
};

type Recv = {
  meta: IncomingMeta;
  received: number;
  written: number;
  chunks: Uint8Array[];
  chunkBytes: number;
  writer: Promise<IncomingWriter>;
  writing: Promise<void>;
  integrity: boolean;
  ackEvery: number;
  digest?: ReturnType<typeof sha256.create>;
  canRestart?: boolean;
  finishing?: boolean;
  flow: boolean;
  attempt: string;
  failed: boolean;
  nextLogAt: number;
  nextProgressAt: number;
};

type Outgoing = {
  paused?: boolean;
  id: string;
  attempt: string;
  ready: boolean;
  resumeOffset: number;
  checking?: boolean;
  integrity?: boolean;
  prefixSha256?: string;
  sha256?: string;
  finishing?: boolean;
  acknowledged: number;
  sent: number;
  window: FlowWindow;
  complete: boolean;
  error?: string;
  waiters: Set<() => void>;
};

type FileChannel = {
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
};

type FileLink = {
  peerId: string;
  turn?: TurnAttempt;
  turnTimer?: number;
  mode: StreamMode;
  dc: FileChannel | null;
  closed: boolean;
  queue: Task[];
  pumping: boolean;
  recv: Recv | null;
  outgoing: Outgoing | null;
};

type Link = FileLink & {
  key: string;
  generation?: string;
  pc: RTCPeerConnection;
  trace: ReturnType<typeof observeRtc>;
  dc: RTCDataChannel | null;
  opened: boolean;
  lastDetailKey?: string;
  pendingOpen: Set<(ok: boolean) => void>;
  pendingIce: RTCIceCandidateInit[];
  pendingLocalIce: RTCIceCandidateInit[];
  localDescriptionSent: boolean;
  ports?: ReturnType<typeof rtcPorts>;
  mappingTimer?: number;
  predictedPort?: number;
};

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export const rtcSupported = typeof RTCPeerConnection !== 'undefined';

const DC_LABEL = 'lumen-file';
const HIGH_WATER = 8 * 1024 * 1024;
const LEGACY_MAX = 25 * 1024 * 1024;

function turnKey(peerId: string, fileId: string): string {
  return `turn/${peerId}/${fileId}`;
}

function errorText(err: unknown, fallback: string): string {
  if (typeof err === 'string') return err;
  return err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : fallback;
}

function peerAbort(reason: unknown, receiving: boolean) {
  switch (reason) {
    case 'cancelled': case '已取消': case '传输已取消':
      return { error: receiving ? '对方已取消发送' : '对方已取消接收', discard: true, senderCancelled: receiving };
    case 'source-changed': case '源文件已变化，请重新选择':
      return { error: '源文件已变化，请重新选择', discard: true };
    case 'integrity': case '文件完整性校验失败，请重新发送':
      return { error: '文件完整性校验失败，请重新发送', discard: true };
    default:
      return { error: String(reason || (receiving ? '发送方已中止传输' : '接收方无法接收文件')).slice(0, 200), discard: false };
  }
}

export class RtcManager {
  private myId: string;
  private readonly hooks: RtcHooks;
  private links = new Map<string, Link>();
  private retries = new Map<string, Promise<boolean>>();
  private liveLinks = new Map<string, FileLink>();
  private statsTimer: ReturnType<typeof setInterval> | undefined;

  constructor(myId: string, hooks: RtcHooks) {
    this.myId = myId;
    this.hooks = hooks;
    if (rtcSupported) {
      this.statsTimer = setInterval(() => this.pollAllLinkStats(), 3000);
    }
  }

  /** 释放统计轮询定时器（房间断开、管理器弃用时调用，与 destroyAll 区分以便 setMyId 复用） */
  dispose(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = undefined;
  }

  private pollAllLinkStats(): void {
    for (const link of this.links.values()) void this.pollLinkStats(link);
  }

  private async pollLinkStats(link: Link): Promise<void> {
    if (link.closed || !link.opened || link.turn) return;
    let stats: RTCStatsReport;
    try {
      stats = await link.pc.getStats();
    } catch {
      return;
    }
    if (link.closed) return;
    const byId = new Map<string, any>();
    let pair: any;
    stats.forEach((report) => {
      const r = report as any;
      byId.set(r.id, r);
      if (r.type === 'candidate-pair' && (r.nominated || r.selected || r.state === 'succeeded')) pair = r;
    });
    if (!pair) return;
    const local = byId.get(pair.localCandidateId);
    const remote = byId.get(pair.remoteCandidateId);
    const detail: LinkDetailInfo = {
      engine: 'webrtc',
      candidateType: local?.candidateType,
      remoteCandidateType: remote?.candidateType,
      family: remote?.address?.includes(':') ? 6 : remote?.address?.includes('.') && !remote.address.endsWith('.local') ? 4 : undefined,
      protocol: local?.protocol,
      localPort: local?.port,
      remotePort: remote?.port,
      rttMs: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : undefined,
      bytesSent: pair.bytesSent,
      bytesReceived: pair.bytesReceived,
      pairType: local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay'
        : remote?.foundation === 'LumenNext' || (link.predictedPort && local?.port === link.predictedPort && local?.candidateType === 'prflx')
          ? 'predicted' : 'direct',
    };
    const key = JSON.stringify(detail);
    if (link.lastDetailKey === key) return;
    link.lastDetailKey = key;
    this.hooks.onLinkDetail?.(link.peerId, detail);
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

  /** 成员进入房间后提前建链；非发起方也会唤醒旧版客户端。 */
  connectPeer(peerId: string): void {
    this.ensure(peerId);
  }

  /** 拿到（必要时创建）与某对端的链路 */
  private ensure(peerId: string, turn?: TurnAttempt, server?: RTCIceServer): Link | null {
    if (!rtcSupported || !peerId || peerId === this.myId) return null;
    const key = turn ? turnKey(peerId, turn.fileId) : peerId;
    const existing = this.links.get(key);
    if (existing && !existing.closed) return existing;

    // 每次手动中继独立建链。只有发送方持有中继凭据，接收端沿用普通 ICE 配置。
    const isOfferer = turn ? turn.sender : this.myId < peerId;
    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({
        iceServers: server ? [server] : ICE_SERVERS, iceTransportPolicy: server ? 'relay' : 'all', bundlePolicy: 'max-bundle',
      });
    } catch (error) {
      diagnostic('rtc.create-error', { self: this.myId, peer: peerId, error: failureKind(error) });
      return null;
    }
    const link: Link = {
      key, peerId, turn,
      generation: !turn && isOfferer ? randomId(16) : undefined,
      mode: turn ? 'turn' : 'p2p',
      pc,
      trace: observeRtc(pc, this.myId, peerId, isOfferer),
      dc: null,
      opened: false,
      closed: false,
      pendingOpen: new Set(),
      pendingIce: [],
      pendingLocalIce: [],
      localDescriptionSent: false,
      queue: [],
      pumping: false,
      recv: null,
      outgoing: null,
    };
    this.links.set(key, link);
    if (!turn) this.hooks.onLinkState(peerId, 'connecting');
    else link.turnTimer = window.setTimeout(() => this.closeLink(link, 'turn-idle'), 45_000);

    const localMappings: RTCIceCandidate[] = [];
    const announce = (candidate: RTCIceCandidateInit) => {
      if (link.localDescriptionSent) this.sendSignal(link, { kind: 'ice', candidate });
      else link.pendingLocalIce.push(candidate);
    };
    if (!turn) {
      link.ports = rtcPorts(announce, () => !link.closed && !link.opened && pc.connectionState !== 'connected',
        link.trace?.log ?? diagnostic, link.trace?.id);
    }
    link.trace?.log('rtc.policy', {
      mode: ROOM_MODE, autoMap: !!link.ports?.automatic, forwarded: !turn && Boolean(DESKTOP_CONNECTION?.forwardedPorts),
      stunServers: server ? 0 : ICE_SERVERS.length, engine: 'webrtc', route: link.mode, transfer: turn?.fileId,
    });
    pc.onicecandidate = ({ candidate }) => {
      if (link.closed || !candidate) return;
      announce(candidate.toJSON());
      link.ports?.observe(candidate);
      if (link.ports?.automatic && candidate.type === 'srflx' && candidate.protocol === 'udp' && addressScope(candidate.address) === 'public-v4') {
        localMappings.push(candidate);
        if (localMappings.length === 2) {
          link.mappingTimer = window.setTimeout(() => {
            const checking = () => !link.closed && !link.opened && !link.ports?.announced && pc.iceConnectionState === 'checking';
            if (!checking()) return;
            void pc.getStats().then(report => {
              if (!checking()) return;
              const next = adjacentMapping(localMappings, report);
              if (!next.candidate) {
                link.trace?.log('rtc.prediction-skipped', { reason: next.reason });
                return;
              }
              link.predictedPort = next.port;
              link.trace?.log('rtc.predicted-candidate', { port: next.port, lowerPort: next.low, upperPort: next.high });
              announce(next.candidate);
            }).catch(error => link.trace?.log('rtc.prediction-skipped', { reason: failureKind(error) }));
          }, 3000);
        }
      }
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'failed') this.closeLink(link, 'failed');
      else if (st === 'disconnected') {
        // 给 ICE 一点自救时间，8 秒后仍断开则回收
        setTimeout(() => {
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            this.closeLink(link, 'disconnected');
          }
        }, 8000);
      }
    };

    pc.ondatachannel = (ev) => this.bindChannel(link, ev.channel);

    if (isOfferer) {
      this.bindChannel(link, pc.createDataChannel(DC_LABEL, { ordered: true }));
      this.makeOffer(link);
    } else if (!turn) {
      this.sendSignal(link, { kind: 'start' });
    }

    return link;
  }

  private async makeOffer(link: Link): Promise<void> {
    let stage = 'create-offer';
    try {
      const offer = await link.pc.createOffer();
      stage = 'set-local-offer';
      await link.pc.setLocalDescription(offer);
      this.sendDescription(link, { kind: 'offer', sdp: offer.sdp || '' });
    } catch (error) {
      link.trace?.log('rtc.operation-error', { stage, error: failureKind(error), signaling: link.pc.signalingState });
      this.closeLink(link, 'offer-failed');
    }
  }

  private bindChannel(link: Link, dc: RTCDataChannel): void {
    link.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = HIGH_WATER / 2;

    dc.onopen = () => {
      if (link.closed) return;
      link.trace?.log('rtc.channel', { channelState: dc.readyState });
      link.opened = true;
      if (!link.ports?.announced) link.ports?.release();
      if (link.turn) this.hooks.onTurnState?.(link.turn.session, link.peerId, true);
      else this.hooks.onLinkState(link.peerId, 'open');
      void this.pollLinkStats(link);
      for (const resolve of link.pendingOpen) resolve(true);
      link.pendingOpen.clear();
      void this.pump(link);
    };

    dc.onclose = () => {
      link.opened = false;
      link.trace?.log('rtc.channel', { channelState: dc.readyState });
      this.closeLink(link, 'channel-closed');
    };

    dc.onerror = (event) => {
      const error = (event as RTCErrorEvent).error;
      link.trace?.log('rtc.channel-error', { channelState: dc.readyState, error: error?.errorDetail, code: error?.sctpCauseCode ?? undefined });
      for (const resolve of link.pendingOpen) resolve(false);
      link.pendingOpen.clear();
      if (link.outgoing) {
        link.outgoing.error = '点对点连接异常，请重试';
        for (const wake of link.outgoing.waiters) wake();
      }
      if (link.recv) this.failReceive(link, link.recv, '点对点连接异常，请让发送方重试');
    };

    dc.onmessage = (ev) => {
      if (typeof ev.data === 'string') this.onChannelMessage(link, ev.data);
      else if (ev.data instanceof ArrayBuffer) this.onChannelMessage(link, new Uint8Array(ev.data));
    };
  }

  openLivePeer(peerId: string, socket: WebSocket): boolean {
    if (socket.readyState !== WebSocket.OPEN || peerId === this.myId) return false;
    if (this.liveLinks.has(peerId)) return true;
    this.liveLinks.set(peerId, {
      peerId,
      mode: 'live',
      dc: {
        get readyState() { return socket.readyState === WebSocket.OPEN ? 'open' : 'closed'; },
        get bufferedAmount() { return socket.bufferedAmount; },
        send(data) {
          if (socket.readyState !== WebSocket.OPEN) throw new Error('房间连接已断开，请重试');
          socket.send(encodeLiveFrame(peerId, data));
        },
      },
      closed: false,
      queue: [],
      pumping: false,
      recv: null,
      outgoing: null,
    });
    return true;
  }

  handleLiveFrame(from: string, data: string | Uint8Array<ArrayBuffer>, socket: WebSocket): void {
    if (!this.openLivePeer(from, socket)) return;
    const link = this.liveLinks.get(from);
    if (link) this.onChannelMessage(link, data);
  }

  closeLivePeer(peerId: string, reason = '文件传输已中断，请重试'): void {
    const link = this.liveLinks.get(peerId);
    if (!link) return;
    this.liveLinks.delete(peerId);
    this.closeFileLink(link, reason);
  }

  closeLivePeers(): void {
    for (const peerId of this.liveLinks.keys()) this.closeLivePeer(peerId);
  }

  private onChannelMessage(link: FileLink, data: string | Uint8Array<ArrayBuffer>): void {
    if (link.closed) return;
    if (typeof data === 'string') {
      let msg: any;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      const outgoing = link.outgoing;
      if (outgoing && msg?.id === outgoing.id && msg.attempt === outgoing.attempt) {
        if (msg.k === 'checking' && !outgoing.ready) outgoing.checking = true;
        if (msg.k === 'ready' && !outgoing.ready) {
          outgoing.ready = true;
          outgoing.integrity = msg.integrity === 'sha256';
          outgoing.prefixSha256 = msg.prefixSha256;
          outgoing.resumeOffset = msg.offset ?? 0;
          outgoing.window.ready(link.mode, msg.ackEvery, outgoing.resumeOffset, performance.now());
        }
        else if (msg.k === 'ack' && Number.isSafeInteger(msg.received) &&
            msg.received > outgoing.acknowledged && msg.received <= outgoing.sent) {
          if (outgoing.acknowledged === outgoing.resumeOffset && link.turn) {
            diagnostic('transfer.first-ack', { peer: link.peerId, transfer: outgoing.id, attempt: outgoing.attempt,
              mode: link.mode, sentBytes: outgoing.sent, ackBytes: msg.received });
          }
          outgoing.acknowledged = msg.received;
          outgoing.window.acknowledge(msg.received, performance.now());
        }
        else if (msg.k === 'complete' && outgoing.finishing) {
          if (outgoing.integrity && msg.sha256 !== outgoing.sha256) outgoing.error = '接收方完整性校验失败';
          else outgoing.complete = true;
        }
        else if (msg.k === 'abort') outgoing.error = peerAbort(msg.reason, false).error;
        for (const wake of outgoing.waiters) wake();
      }
      const receiving = link.recv;
      if (msg?.k === 'pause' && receiving?.flow && receiving.meta.id === msg.id
        && receiving.attempt === msg.attempt && typeof msg.paused === 'boolean') {
        this.hooks.onIncomingPause?.(link.peerId, msg.id, msg.paused);
      }
      if (msg?.k === 'abort' && receiving && receiving.meta.id === msg.id && (!receiving.flow || receiving.attempt === msg.attempt)) {
        const failure = peerAbort(msg.reason, true);
        this.failReceive(link, receiving, failure.error, 'peer-abort', failure);
      }
      if (msg?.k === 'restart' && receiving?.canRestart && receiving.meta.id === msg.id && receiving.attempt === msg.attempt) {
        receiving.canRestart = false;
        receiving.writing = receiving.writing.then(async () => {
          const writer = await receiving.writer;
          if (receiving.failed) return;
          await writer.restart!();
          if (receiving.failed) return;
          receiving.received = receiving.written = 0;
          this.hooks.onIncomingProgress(link.peerId, msg.id, 0, receiving.meta.size);
          link.dc?.send(JSON.stringify({ k: 'ready', id: msg.id, attempt: msg.attempt, offset: 0,
            integrity: 'sha256', ackEvery: receiving.ackEvery }));
        });
        void receiving.writing.catch(err => this.failReceive(link, receiving, errorText(err, '重新接收失败'), 'restart', { discard: true }));
      }
      if (msg?.k === 'meta') {
        const meta: IncomingMeta = {
          id: String(msg.id || ''),
          name: String(msg.name || 'file'),
          size: Number(msg.size) || 0,
          mime: String(msg.mime || 'application/octet-stream'),
        };
        const attempt = typeof msg.attempt === 'string' ? msg.attempt : '';
        const flow = msg.flow === 1 && /^[a-z0-9]{12,32}$/.test(attempt);
        const integrity = flow && msg.integrity === 'sha256';
        if (link.mode !== 'p2p' && !flow) return;
        if (link.turn && (link.turn.sender || meta.id !== link.turn.fileId || link.recv)) return;
        if (link.turn) window.clearTimeout(link.turnTimer);
        if (link.recv) this.failReceive(link, link.recv, '文件接收被中断');
        if (integrity && link.dc?.readyState === 'open') {
          link.dc.send(JSON.stringify({ k: 'checking', id: meta.id, attempt }));
        }
        const recv: Recv = {
          meta, integrity, received: 0, written: 0, chunks: [], chunkBytes: 0,
          ackEvery: link.mode === 'turn' ? TURN_ACK : link.mode === 'p2p' && msg.window === 1 ? DIRECT_ACK : FLOW_WINDOW,
          writer: this.hooks.onIncomingStart(link.peerId, meta, flow, link.mode, integrity),
          writing: Promise.resolve(), flow, attempt, failed: false, nextLogAt: Date.now() + 10_000, nextProgressAt: 0,
        };
        link.recv = recv;
        const fields = { direction: 'in', peer: link.peerId, transfer: meta.id, attempt, mode: link.mode, bytes: meta.size, flow };
        diagnostic('transfer.start', fields);
        void recv.writer.then((writer) => {
          if (flow && link.recv === recv && link.dc?.readyState === 'open') {
            const offset = writer.resumeOffset && writer.resumeOffset > 0 && writer.resumeOffset < meta.size ? writer.resumeOffset : 0;
            if (integrity && !writer.verifies) recv.digest = sha256.create();
            if (offset > 0) {
              if (!integrity || !writer.verifies || !writer.prefixSha256 || !writer.restart) {
                throw new Error('无法校验已有文件，请重试');
              }
              recv.canRestart = true;
              recv.received = offset;
              recv.written = offset;
            }
            link.dc.send(JSON.stringify({ k: 'ready', id: meta.id, attempt,
              integrity: integrity ? 'sha256' : undefined, prefixSha256: writer.prefixSha256,
              ackEvery: recv.ackEvery, ...(offset > 0 ? { offset } : {}) }));
            diagnostic('transfer.ready', { ...fields, resumeOffset: offset || undefined });
          }
        }).catch((err) => this.failReceive(link, recv, errorText(err, '无法准备接收文件'), 'prepare-writer'));
      } else if (msg?.k === 'done' && link.recv) {
        const recv = link.recv;
        if (recv.finishing || msg.id !== recv.meta.id || (recv.flow && msg.attempt !== recv.attempt)) return;
        recv.finishing = true;
        if (recv.received !== recv.meta.size) {
          this.failReceive(link, recv, '数据不完整');
          return;
        }
        this.flushReceive(link, recv);
        recv.writing = recv.writing.then(async () => {
          if (recv.failed) return;
          const writer = await recv.writer;
          if (recv.integrity && (typeof msg.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(msg.sha256)
              || (recv.digest && bytesToHex(recv.digest.digest()) !== msg.sha256))) {
            throw new Error('文件完整性校验失败，请重新发送');
          }
          const result = await writer.finish(recv.integrity ? msg.sha256 : undefined);
          if (recv.failed) return;
          if (link.recv === recv) link.recv = null;
          this.hooks.onIncomingDone(link.peerId, recv.meta, result);
          if (recv.flow && link.dc?.readyState === 'open') {
            link.dc.send(JSON.stringify({ k: 'complete', id: recv.meta.id, attempt: recv.attempt,
              sha256: recv.integrity ? msg.sha256 : undefined }));
          }
          diagnostic('transfer.complete', { direction: 'in', peer: link.peerId, transfer: recv.meta.id,
            attempt: recv.attempt, mode: link.mode, writtenBytes: recv.written });
        });
        void recv.writing.catch((err) => this.failReceive(link, recv, errorText(err, '保存接收文件失败'), 'finish-writer', { discard: true }));
      }
      return;
    }

    // 二进制分片
    const recv = link.recv;
    if (!recv || recv.failed || recv.finishing) return;
    recv.canRestart = false;
    const received = recv.received + data.byteLength;
    if (received > recv.meta.size) {
      this.failReceive(link, recv, '接收数据超出文件大小');
      return;
    }
    const pendingLimit = link.mode === 'live' ? FLOW_WINDOW + LIVE_CHUNK_SIZE : 4 * FLOW_WINDOW + CHUNK_SIZE;
    if (recv.flow && received - recv.written > pendingLimit) {
      this.failReceive(link, recv, '文件数据到达过快，请重试');
      return;
    }
    recv.chunks.push(data);
    recv.chunkBytes += data.byteLength;
    recv.received = received;
    if (recv.chunkBytes >= recv.ackEvery || recv.received === recv.meta.size) this.flushReceive(link, recv);
  }

  private flushReceive(link: FileLink, recv: Recv): void {
    if (!recv.chunkBytes || recv.failed) return;
    const data = new Uint8Array(recv.chunkBytes);
    let offset = 0;
    for (const chunk of recv.chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
    const written = recv.received;
    recv.chunks = [];
    recv.chunkBytes = 0;
    recv.writing = recv.writing.then(async () => {
      if (recv.failed) return;
      const writer = await recv.writer;
      recv.digest?.update(data);
      await writer.write(data.buffer);
      if (recv.failed) return;
      recv.written = written;
      if (Date.now() >= recv.nextLogAt) {
        recv.nextLogAt = Date.now() + 10_000;
        diagnostic('transfer.progress', { direction: 'in', peer: link.peerId, transfer: recv.meta.id,
          attempt: recv.attempt, mode: link.mode, bytes: recv.meta.size, writtenBytes: written });
      }
      // 确认与界面刷新分离，快速中继时无需每写入一小块就重绘消息列表。
      if (written === recv.meta.size || Date.now() >= recv.nextProgressAt) {
        this.hooks.onIncomingProgress(link.peerId, recv.meta.id, written, recv.meta.size);
        recv.nextProgressAt = Date.now() + 100;
      }
      if (recv.flow && link.dc?.readyState === 'open') {
        link.dc.send(JSON.stringify({ k: 'ack', id: recv.meta.id, attempt: recv.attempt, received: written }));
      }
    });
    void recv.writing.catch((err) => this.failReceive(link, recv, errorText(err, '写入接收文件失败'), 'write'));
  }

  private failReceive(link: FileLink, recv: Recv, reason: string, stage = 'receive',
    { discard = false, senderCancelled = false }: { discard?: boolean; senderCancelled?: boolean } = {}): void {
    if (recv.failed) return;
    recv.failed = true;
    diagnostic('transfer.failed', { direction: 'in', peer: link.peerId, transfer: recv.meta.id, attempt: recv.attempt,
      mode: link.mode, stage, error: failureKind(reason), bytes: recv.meta.size, receivedBytes: recv.received, writtenBytes: recv.written });
    if (link.recv === recv) link.recv = null;
    void recv.writing.catch(() => {}).then(() => recv.writer.then((writer) => writer.abort(discard)).catch(() => {}));
    this.hooks.onIncomingError(link.peerId, recv.meta.id, reason, senderCancelled);
    if (link.dc?.readyState === 'open') {
      try { link.dc.send(JSON.stringify({ k: 'abort', id: recv.meta.id, attempt: recv.attempt, reason })); } catch { /* 已断开 */ }
    }
    this.endAbortedTurn(link);
  }

  /** 处理来自信令通道的 SDP / ICE */
  async handleSignal(from: string, signal: SignalData): Promise<void> {
    if (!rtcSupported || !signal) return;
    let link: Link | null;
    let data: RtcSignal;
    if (signal.kind === 'turn') {
      const { session, fileId } = signal;
      data = signal.data;
      if (typeof session !== 'string' || !/^[a-z0-9]{16}$/.test(session) ||
          typeof fileId !== 'string' || !/^[a-z0-9]{12}$/.test(fileId) || !data) return;
      const current = this.links.get(turnKey(from, fileId));
      if (data.kind === 'offer') {
        if (typeof data.sdp !== 'string' || current?.turn?.sender || current?.turn?.session === session) return;
        if (current) this.closeLink(current, 'turn-retry');
        if ([...this.links.values()].filter(l => l.peerId === from && l.turn && !l.turn.sender).length >= 4) return;
        link = this.ensure(from, { fileId, session, sender: false });
      } else {
        if (!current?.turn || current.turn.session !== session ||
            !(data.kind === 'ice' || (current.turn.sender && data.kind === 'answer'))) return;
        link = current;
      }
    } else {
      if (signal.kind === 'native-offer' || signal.kind === 'native-answer' || signal.kind === 'native-file') return;
      data = signal;
      if (data.kind === 'reset') {
        const previous = this.links.get(from);
        if (previous && this.retries.has(from) && !previous.opened) return;
        if (previous) this.closeLink(previous, 'remote-reset');
        const next = this.ensure(from);
        (previous?.trace || next?.trace)?.signal('in', data);
        return;
      }
      link = this.ensure(from);
      if (link && data.generation) {
        if (typeof data.generation !== 'string' || !/^[a-z0-9]{16}$/.test(data.generation)) return;
        if (link.generation && link.generation !== data.generation) return;
        if (data.kind === 'offer') link.generation = data.generation;
      }
    }
    if (!link) return;
    link.trace?.signal('in', data);

    let stage: string = data.kind;
    try {
      if (data.kind === 'offer') {
        // 角色冲突兜底：对方发 offer 说明它自认 offerer
        stage = 'set-remote-offer';
        await link.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
        await this.flushIce(link);
        stage = 'create-answer';
        const answer = await link.pc.createAnswer();
        stage = 'set-local-answer';
        await link.pc.setLocalDescription(answer);
        this.sendDescription(link, { kind: 'answer', sdp: answer.sdp || '' });
      } else if (data.kind === 'answer') {
        if (link.pc.signalingState === 'have-local-offer') {
          stage = 'set-remote-answer';
          await link.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
          await this.flushIce(link);
        } else {
          link.trace?.log('rtc.signal-ignored', { kind: data.kind, signaling: link.pc.signalingState });
        }
      } else if (data.kind === 'ice') {
        if (!link.pc.remoteDescription) {
          link.pendingIce.push(data.candidate);
          link.trace?.log('rtc.ice-queued', { pending: link.pendingIce.length });
        } else await this.addIce(link, data.candidate);
      }
    } catch (error) {
      link.trace?.log('rtc.operation-error', { stage, error: failureKind(error), signaling: link.pc.signalingState });
      if (link.turn) this.closeLink(link, 'turn-signal-failed');
    }
  }

  restart(peerId: string): void {
    const previous = this.links.get(peerId);
    if (previous) this.closeLink(previous, 'local-retry');
    const reset = { kind: 'reset' } as const;
    const sent = this.hooks.sendSignal(peerId, reset);
    const next = this.ensure(peerId);
    (previous?.trace || next?.trace)?.signal('out', reset, sent);
  }

  /** 同时发送多个文件时共享一轮重试，避免相互重置正在协商的连接。 */
  retryOpen(peerId: string, fileId: string): Promise<boolean> {
    if (this.isOpen(peerId)) return Promise.resolve(true);
    const pending = this.retries.get(peerId);
    if (pending) return pending;
    this.restart(peerId);
    const result = this.waitOpen(peerId, 8000, fileId).finally(() => {
      if (this.retries.get(peerId) === result) this.retries.delete(peerId);
    });
    this.retries.set(peerId, result);
    return result;
  }

  pauseFile(id: string, paused: boolean): void {
    for (const link of this.links.values()) {
      const queued = link.queue.find(task => task.id === id);
      if (queued) {
        queued.paused = paused;
        if (!paused) void this.pump(link);
      }
      const tx = link.outgoing;
      if (tx?.id !== id || tx.finishing || link.dc?.readyState !== 'open') continue;
      tx.paused = paused;
      try {
        link.dc.send(JSON.stringify({ k: 'pause', id, attempt: tx.attempt, paused }));
      } catch {
        tx.error = '传输连接中断';
      }
      for (const wake of tx.waiters) wake();
    }
  }

  cancelFile(id: string, reason = '传输已取消'): void {
    for (const link of this.links.values()) {
      if (link.turn?.sender && link.turn.fileId === id && !link.outgoing) this.closeLink(link, 'cancelled');
    }
    for (const link of [...this.links.values(), ...this.liveLinks.values()]) {
      link.queue = link.queue.filter((task) => task.id !== id);
      if (link.outgoing?.id === id) {
        link.outgoing.error = reason;
        for (const wake of link.outgoing.waiters) wake();
      }
    }
  }

  /** 来自房间的取消通知只允许终止原发送者的接收任务。 */
  cancelIncoming(id: string, from?: string): boolean {
    const link = [...this.links.values(), ...this.liveLinks.values()]
      .find(l => (!from || l.peerId === from) && l.recv?.meta.id === id);
    if (link?.recv) {
      this.failReceive(link, link.recv, from ? '对方已取消发送' : '对方已取消接收', 'cancel', { discard: true, senderCancelled: !!from });
    }
    // TURN 首包未到时还没有 recv，也要释放这次专用连接。
    for (const turn of this.links.values()) {
      if (turn === link || !turn.turn || turn.turn.sender || turn.turn.fileId !== id || (from && turn.peerId !== from)) continue;
      this.closeLink(turn, 'cancelled');
      if (!from) this.hooks.onIncomingError(turn.peerId, id, '已取消');
    }
    return !!link;
  }

  private async flushIce(link: Link): Promise<void> {
    for (const candidate of link.pendingIce.splice(0)) {
      await this.addIce(link, candidate);
    }
  }

  private async addIce(link: Link, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await link.pc.addIceCandidate(candidate);
      link.trace?.log('rtc.ice-applied', { ok: true });
    } catch (error) {
      link.trace?.log('rtc.operation-error', { stage: 'add-ice', error: failureKind(error), signaling: link.pc.signalingState });
    }
  }

  private sendSignal(link: Link, data: RtcSignal): void {
    const turn = link.turn;
    const sent = this.hooks.sendSignal(link.peerId, turn
      ? { kind: 'turn', fileId: turn.fileId, session: turn.session, data }
      : link.generation ? { ...data, generation: link.generation } : data);
    link.trace?.signal('out', data, sent);
  }

  private sendDescription(link: Link, data: RtcSignal): void {
    if (link.closed) return;
    this.sendSignal(link, data);
    link.localDescriptionSent = true;
    for (const candidate of link.pendingLocalIce.splice(0)) {
      this.sendSignal(link, { kind: 'ice', candidate });
    }
  }

  /** 等待链路可用；超时返回 false（调用方据此回退中转） */
  waitOpen(peerId: string, timeoutMs: number, transfer: string): Promise<boolean> {
    return this.waitLink(this.ensure(peerId), timeoutMs, transfer);
  }

  waitTurnOpen(peerId: string, fileId: string, server: RTCIceServer): Promise<boolean> {
    if (this.links.has(turnKey(peerId, fileId))) return Promise.resolve(false);
    const attempt = { fileId, session: randomId(16), sender: true };
    return this.waitLink(this.ensure(peerId, attempt, server), 20_000, fileId);
  }

  closeTurn(fileId: string): void {
    for (const link of this.links.values()) {
      if (link.turn?.sender && link.turn.fileId === fileId) this.closeLink(link, 'turn-ended');
    }
  }

  // DataChannel 关闭前会发送已排队的 abort。立即关闭 PeerConnection 会丢掉这条通知。
  private endAbortedTurn(link: FileLink): void {
    if (!link.turn || link.closed) return;
    const turn = this.links.get(turnKey(link.peerId, link.turn.fileId));
    if (turn !== link) return;
    this.hooks.onTurnState?.(link.turn.session, link.peerId, false);
    window.clearTimeout(turn.turnTimer);
    turn.turnTimer = window.setTimeout(() => this.closeLink(turn, 'turn-idle'), 45_000);
    turn.dc?.close();
  }

  private waitLink(link: Link | null, timeoutMs: number, transfer: string): Promise<boolean> {
    if (!link) return Promise.resolve(false);
    if (link.opened) return Promise.resolve(true);
    link.trace?.log('rtc.wait', { transfer, timeoutMs });

    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        link.pendingOpen.delete(done);
        link.trace?.log('rtc.wait-end', { transfer, ok, connection: link.pc.connectionState });
        resolve(ok);
      };
      const timer = setTimeout(() => {
        link.trace?.log('rtc.wait-timeout', { transfer, timeoutMs });
        void link.trace?.snapshot('wait-timeout');
        done(false);
      }, timeoutMs);
      link.pendingOpen.add(done);
    });
  }

  /** 把文件排进该对端的发送队列 */
  enqueue(peerId: string, mode: StreamMode, id: string, file: SendFile, onProgress?: (s: number, t: number) => void, onError?: (reason: string) => void): void {
    const link = mode === 'live' ? this.liveLinks.get(peerId) : this.links.get(mode === 'turn' ? turnKey(peerId, id) : peerId);
    if (link?.dc?.readyState !== 'open') {
      onError?.(mode === 'live' ? '房间连接已断开，请重试' : mode === 'turn' ? 'TURN 中继已断开，请重试' : '点对点连接已断开，请重试');
      return;
    }
    if (link.turn) window.clearTimeout(link.turnTimer);
    link.queue.push({ id, file, onProgress, onError });
    void this.pump(link);
  }

  private async pump(link: FileLink): Promise<void> {
    if (link.pumping) return;
    link.pumping = true;
    try {
      while (!link.closed && link.queue.length && link.dc?.readyState === 'open') {
        const index = link.queue.findIndex(task => !task.paused);
        if (index === -1) return;
        const [task] = link.queue.splice(index, 1);
        try {
          await this.sendOne(link, task);
        } catch (err) {
          // 单个文件失败不阻塞后续
          console.warn('[lumen] file stream failed', err);
          task.onError?.(err instanceof Error ? err.message : '文件传输中断，请重试');
        }
      }
    } finally {
      link.pumping = false;
    }
  }

  private async sendOne(link: FileLink, task: Task): Promise<void> {
    const dc = link.dc;
    if (!dc || dc.readyState !== 'open') throw new Error('link-closed');
    const outgoing: Outgoing = {
      id: task.id, attempt: randomId(16), ready: false, resumeOffset: 0,
      sent: 0, acknowledged: 0, window: new FlowWindow(), complete: false, waiters: new Set(),
    };
    link.outgoing = outgoing;
    const fields = { direction: 'out', peer: link.peerId, transfer: task.id, attempt: outgoing.attempt, mode: link.mode, bytes: task.file.size };
    let stage = 'metadata';
    let sent = 0;
    let nextLogAt = Date.now() + 10_000;
    diagnostic('transfer.start', fields);
    try {
      dc.send(JSON.stringify({
        k: 'meta', id: task.id, name: task.file.name.slice(0, 180), size: task.file.size,
        mime: task.file.type || 'application/octet-stream', flow: 1, integrity: 'sha256', attempt: outgoing.attempt,
        window: link.mode === 'p2p' ? 1 : undefined,
      }));
      stage = 'wait-ready';
      const flow = await this.waitOutgoing(link, outgoing, () => outgoing.ready || !!outgoing.checking, link.mode === 'p2p' ? 3000 : 15_000);
      if (outgoing.checking && !outgoing.ready && !await this.waitOutgoing(link, outgoing, () => outgoing.ready, 300_000)) {
        throw new Error('等待接收方校验断点超时，请重试');
      }
      diagnostic('transfer.ready', { ...fields, flow, windowBytes: outgoing.window.limit });
      const total = task.file.size;
      if (link.mode !== 'p2p' && !flow) throw new Error('接收方未准备好，请确认对方在线后重试');
      if (!flow && total > LEGACY_MAX) {
        dc.send(JSON.stringify({ k: 'done', id: task.id, size: 0, attempt: outgoing.attempt }));
        throw new Error('接收方客户端版本过旧，请双方更新后重试大文件');
      }

      let resumeFrom = flow ? outgoing.resumeOffset : 0;
      let digest = outgoing.integrity ? sha256.create() : undefined;
      if (resumeFrom !== 0) {
        if (!digest || !Number.isSafeInteger(resumeFrom) || resumeFrom < 0 || resumeFrom >= total) {
          throw new Error('无法校验断点，请双方更新后重新发送');
        }
        stage = 'verify-prefix';
        const prefix = sourceStream(task.file, 0, resumeFrom).getReader();
        try {
          while (true) {
            if (outgoing.error) throw new Error(outgoing.error);
            const chunk = await prefix.read();
            if (chunk.done) break;
            digest.update(chunk.value);
          }
        } finally {
          await prefix.cancel().catch(() => {});
          prefix.releaseLock();
        }
        if (bytesToHex(digest.clone().digest()) !== outgoing.prefixSha256) {
          outgoing.ready = false;
          dc.send(JSON.stringify({ k: 'restart', id: task.id, attempt: outgoing.attempt }));
          if (!await this.waitOutgoing(link, outgoing, () => outgoing.ready, 60_000)
              || outgoing.resumeOffset !== 0 || !outgoing.integrity) {
            throw new Error('旧断点不匹配，无法重新开始传输');
          }
          resumeFrom = 0;
          digest = sha256.create();
        }
      }
      sent = resumeFrom;
      let lastAck = resumeFrom;
      if (resumeFrom > 0) {
        outgoing.acknowledged = Math.max(outgoing.acknowledged, resumeFrom);
        if (sent < total) task.onProgress?.(sent, total);
      }
      stage = 'stream';
      const reader = sourceStream(task.file, resumeFrom).getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
          digest?.update(bytes);

          const chunkSize = link.mode === 'live' ? LIVE_CHUNK_SIZE : CHUNK_SIZE;
          for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
            const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
            await this.drain(dc, outgoing);
            if (outgoing.paused) await this.waitOutgoing(link, outgoing, () => !outgoing.paused, 0);
            if (outgoing.error) throw new Error(outgoing.error);
            dc.send(slice);
            sent += slice.byteLength;
            outgoing.sent = sent;
            if (flow) {
              // 每个累计 ACK 都能腾出发送额度。文件尾仍等全部写入确认。
              while (sent - outgoing.acknowledged > (sent === total ? 0 : outgoing.window.limit - 1)) {
                stage = 'wait-write-ack';
                const before = outgoing.acknowledged;
                if (!await this.waitOutgoing(link, outgoing, () => outgoing.acknowledged > before, 60_000)) {
                  throw new Error(link.turn ? 'TURN 中继超时，60 秒未收到新确认，请检查双方网络或改用实时转发'
                    : '等待接收确认超时，请检查双方网络并重试');
                }
              }
              if (outgoing.acknowledged > lastAck) {
                lastAck = outgoing.acknowledged;
                if (lastAck < total) task.onProgress?.(lastAck, total);
                if (Date.now() >= nextLogAt) {
                  nextLogAt = Date.now() + 10_000;
                  diagnostic('transfer.progress', { ...fields, sentBytes: sent, ackBytes: lastAck,
                    windowBytes: outgoing.window.limit, buffered: dc.bufferedAmount });
                }
              }
              stage = 'stream';
            } else if (!flow && sent < total) {
              task.onProgress?.(sent, total);
            }
          }
        }
      } finally {
        if (sent < total) await reader.cancel?.().catch(() => {});
        reader.releaseLock?.();
      }

      stage = 'wait-complete';
      if (outgoing.paused) await this.waitOutgoing(link, outgoing, () => !outgoing.paused, 0);
      if (sent !== total) throw new Error('源文件已变化，请重新选择');
      outgoing.sha256 = digest ? bytesToHex(digest.digest()) : undefined;
      outgoing.finishing = true;
      dc.send(JSON.stringify({ k: 'done', id: task.id, size: total, sha256: outgoing.sha256, attempt: outgoing.attempt }));
      if (flow && !await this.waitOutgoing(link, outgoing, () => outgoing.complete, 60_000)) {
        throw new Error('接收方保存超时，请重试');
      }
      task.onProgress?.(total, total);
      diagnostic('transfer.complete', { ...fields, sentBytes: sent, ackBytes: outgoing.acknowledged, flow });
    } catch (err) {
      diagnostic('transfer.failed', { ...fields, stage, error: failureKind(err), sentBytes: sent, ackBytes: outgoing.acknowledged,
        buffered: dc.bufferedAmount, channelState: dc.readyState });
      if (dc.readyState === 'open') {
        try { dc.send(JSON.stringify({ k: 'abort', id: task.id, attempt: outgoing.attempt, reason: err instanceof Error ? err.message : '发送失败' })); } catch { /* 已断开 */ }
      }
      this.endAbortedTurn(link);
      throw err;
    } finally {
      if (link.outgoing === outgoing) link.outgoing = null;
    }
  }

  private waitOutgoing(link: FileLink, outgoing: Outgoing, ready: () => boolean, timeout: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const stallTimer = link.turn && setTimeout(() => {
        diagnostic('transfer.waiting', { transfer: outgoing.id, peer: link.peerId, mode: link.mode, attempt: outgoing.attempt,
          sentBytes: outgoing.sent, ackBytes: outgoing.acknowledged, buffered: link.dc?.bufferedAmount, channelState: link.dc?.readyState });
        void this.links.get(turnKey(link.peerId, outgoing.id))?.trace?.snapshot('transfer-waiting');
      }, 10_000);
      const finish = (value: boolean, err?: Error) => {
        clearTimeout(timer);
        clearTimeout(stallTimer);
        outgoing.waiters.delete(wake);
        if (err) reject(err);
        else resolve(value);
      };
      const wake = () => {
        if (outgoing.error || link.closed) finish(false, new Error(outgoing.error || '传输连接中断'));
        else if (ready()) finish(true);
      };
      if (timeout) timer = setTimeout(() => finish(false), timeout);
      outgoing.waiters.add(wake);
      wake();
    });
  }

  private drain(dc: FileChannel, outgoing: Outgoing): Promise<void> {
    if (outgoing.error || dc.readyState !== 'open' || dc.bufferedAmount < HIGH_WATER) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wake = () => {
        if (!outgoing.error && dc.readyState === 'open' && dc.bufferedAmount >= HIGH_WATER / 2) return;
        clearInterval(timer);
        outgoing.waiters.delete(wake);
        resolve();
      };
      const timer = setInterval(wake, 12);
      outgoing.waiters.add(wake);
    });
  }

  destroy(peerId: string, reason = 'peer-left'): void {
    this.retries.delete(peerId);
    for (const link of this.links.values()) {
      if (link.peerId === peerId) this.closeLink(link, reason);
    }
  }

  private closeLink(link: Link, reason: string): void {
    if (link.closed) return;
    const peerId = link.peerId;
    link.trace?.log('rtc.close', { reason, connection: link.pc.connectionState, ice: link.pc.iceConnectionState,
      channel: link.dc?.readyState, pendingIce: link.pendingIce.length, pendingLocalIce: link.pendingLocalIce.length });
    window.clearTimeout(link.mappingTimer);
    window.clearTimeout(link.turnTimer);
    link.trace?.stop();
    this.links.delete(link.key);
    link.ports?.release();
    this.closeFileLink(link, link.turn ? 'TURN 中继中断，请重试' : '点对点连接中断，请重试');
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
    if (link.turn) this.hooks.onTurnState?.(link.turn.session, peerId, false);
    else this.hooks.onLinkState(peerId, 'closed');
  }

  private closeFileLink(link: FileLink, reason: string): void {
    link.closed = true;
    if (link.recv) this.failReceive(link, link.recv, reason);
    if (link.outgoing) {
      link.outgoing.error = reason;
      for (const wake of link.outgoing.waiters) wake();
    }
    for (const task of link.queue.splice(0)) task.onError?.(reason);
  }

  destroyAll(): void {
    this.retries.clear();
    for (const link of this.links.values()) this.closeLink(link, 'room-closed');
    this.closeLivePeers();
  }
}
