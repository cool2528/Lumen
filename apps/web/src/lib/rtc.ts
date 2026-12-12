/**
 * WebRTC P2P 文件通道
 *
 * 特性：
 *   · 每个对端一条直连，角色由 peerId 字典序决定。手选 TURN 时单独建立一次性连接
 *   · 通过信令通道交换 offer / answer / ICE，走已有的 WebSocket
 *   · DataChannel 分片（16 KB）+ 背压控制，千兆局域网可跑满链路
 *   · 新版桌面端按块写入磁盘；浏览器端按块接收并组装 Blob
 *   · 连接中断时通知调用方，由调用方决定是否重试或中转
 */
import { CHUNK_SIZE, LIVE_CHUNK_SIZE, encodeLiveFrame, randomId } from '@lumen/shared';
import { addressScope, diagnostic, failureKind, observeRtc } from './diagnostics';
import { adjacentMapping } from './iceMapping';
import { DESKTOP_CONNECTION } from './env';

type RtcSignal =
  | { kind: 'start' }
  | { kind: 'reset' }
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'ice'; candidate: RTCIceCandidateInit };

type TurnAttempt = { fileId: string; session: string; sender: boolean };
export type SignalData =
  | RtcSignal
  | { kind: 'turn'; fileId: string; session: string; data: RtcSignal }
  | { kind: 'native-offer'; code: string }
  | { kind: 'native-answer'; code: string };

export type IncomingMeta = { id: string; name: string; size: number; mime: string };
export type StreamMode = 'p2p' | 'live' | 'turn';

export type IncomingWriter = {
  write: (data: ArrayBuffer) => Promise<void>;
  finish: () => Promise<{ blob?: Blob; onDisk: boolean; diskToken?: string }>;
  abort: () => Promise<void>;
  /** 可选断点续传起始字节偏移（已落盘的字节数） */
  resumeOffset?: number;
};

/**
 * 单条直连链路的诊断信息（来自 RTCStats 选中的 candidate-pair）。
 * engine/pairType/natProfile 为 native-p2p 接入预留：原生引擎产出同形状数据后 UI 无需改造。
 */
export type LinkDetailInfo = {
  engine?: 'webrtc' | 'native';
  pairType?: 'direct' | 'relay' | 'predicted' | 'manual';
  candidateType?: string;
  remoteCandidateType?: string;
  protocol?: string;
  localPort?: number;
  remotePort?: number;
  rttMs?: number;
  bytesSent?: number;
  bytesReceived?: number;
  natProfile?: string;
};

export type RtcHooks = {
  sendSignal: (to: string, data: SignalData) => boolean;
  onIncomingStart: (from: string, meta: IncomingMeta, flow: boolean, mode: StreamMode) => Promise<IncomingWriter>;
  onIncomingProgress: (from: string, id: string, received: number, total: number) => void;
  onIncomingDone: (from: string, meta: IncomingMeta, result: { blob?: Blob; onDisk: boolean; diskToken?: string }) => void;
  onIncomingError: (from: string, id: string, reason: string) => void;
  onLinkState: (peerId: string, state: 'connecting' | 'open' | 'closed') => void;
  onLinkDetail?: (peerId: string, detail: LinkDetailInfo) => void;
  onTurnState?: (session: string, peerId: string, open: boolean) => void;
};

type Task = {
  id: string;
  file: File;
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
  flow: boolean;
  attempt: string;
  failed: boolean;
  nextLogAt: number;
  nextProgressAt: number;
};

type Outgoing = {
  id: string;
  attempt: string;
  ready: boolean;
  resumeOffset: number;
  acknowledged: number;
  sent: number;
  turnWindow: boolean;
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
  pc: RTCPeerConnection;
  trace: ReturnType<typeof observeRtc>;
  dc: RTCDataChannel | null;
  opened: boolean;
  lastDetailKey?: string;
  pendingOpen: Set<(ok: boolean) => void>;
  pendingIce: RTCIceCandidateInit[];
  pendingLocalIce: RTCIceCandidateInit[];
  localDescriptionSent: boolean;
  mappingOwner?: string;
  mappingAnnounced?: boolean;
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
const FLOW_WINDOW = 1024 * 1024;
// TURN 慢链路尽早确认，限制在途数据。旧接收端只会每 1 MiB 确认一次。
const TURN_ACK = 32 * 1024;
const TURN_WINDOW = 256 * 1024;
const LEGACY_MAX = 25 * 1024 * 1024;

function turnKey(peerId: string, fileId: string): string {
  return `turn/${peerId}/${fileId}`;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : fallback;
}

// An explicit same-port router rule can differ from the mapping STUN observed on its own connection.
function forwardedCandidate(ice: RTCIceCandidate, range: LumenDesktopConnection['webrtcUdpRange']): RTCIceCandidateInit | null {
  const port = ice.relatedPort;
  if (!range?.min || ice.type !== 'srflx' || ice.protocol !== 'udp' || !port || port === ice.port ||
      port < range.min || port > range.max || !ice.address || !/^\d+\.\d+\.\d+\.\d+$/.test(ice.address)) return null;
  const result = ice.toJSON();
  const fields = ice.candidate.split(/\s+/);
  fields[0] = 'candidate:F' + fields[0].slice('candidate:'.length, 'candidate:'.length + 31);
  fields[5] = String(port);
  result.candidate = fields.join(' ');
  return result;
}

function routerCandidate(base: RTCIceCandidate, mapping: LumenRtcPortMapping): RTCIceCandidateInit {
  const fields = base.candidate.split(/\s+/);
  fields[0] = 'candidate:M' + fields[0].slice('candidate:'.length, 'candidate:'.length + 31);
  fields[3] = String(100 * 0x1000000 + ((base.priority || 0) & 0xffffff));
  fields[4] = mapping.address;
  fields[5] = String(mapping.port);
  fields[7] = 'srflx';
  fields.splice(8, 0, 'raddr', '0.0.0.0', 'rport', '0');
  return { ...base.toJSON(), candidate: fields.join(' ') };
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

    const sentMappings = new Set<string>();
    const requestMapping = window.lumenDesktop?.mapRtcUdp;
    const automaticMapping = !turn && requestMapping && DESKTOP_CONNECTION?.mode === 'cloud' &&
      DESKTOP_CONNECTION.autoMapPorts && !DESKTOP_CONNECTION.forwardedPorts;
    const owner = automaticMapping ? link.trace?.id ?? randomId(20) : undefined;
    link.mappingOwner = owner;
    link.trace?.log('rtc.policy', {
      mode: DESKTOP_CONNECTION?.mode, autoMap: Boolean(owner), forwarded: !turn && Boolean(DESKTOP_CONNECTION?.forwardedPorts),
      stunServers: server ? 0 : ICE_SERVERS.length, engine: 'webrtc', route: link.mode, transfer: turn?.fileId,
    });
    const mappingDelay = owner ? new Promise<void>(resolve => window.setTimeout(resolve, 800)) : undefined;
    const requestedPorts = new Set<number>();
    const localMappings: RTCIceCandidate[] = [];
    const announce = (candidate: RTCIceCandidateInit) => {
      if (link.localDescriptionSent) this.sendSignal(link, { kind: 'ice', candidate });
      else link.pendingLocalIce.push(candidate);
    };
    pc.onicecandidate = ({ candidate }) => {
      if (link.closed || !candidate) return;
      announce(candidate.toJSON());
      if (owner && candidate.type === 'srflx' && candidate.protocol === 'udp' && addressScope(candidate.address) === 'public-v4') {
        localMappings.push(candidate);
        if (localMappings.length === 2) {
          link.mappingTimer = window.setTimeout(() => {
            const checking = () => !link.closed && !link.opened && !link.mappingAnnounced && pc.iceConnectionState === 'checking';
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
      if (!turn && DESKTOP_CONNECTION?.mode === 'cloud' && DESKTOP_CONNECTION.forwardedPorts) {
        const mapped = forwardedCandidate(candidate, DESKTOP_CONNECTION.webrtcUdpRange);
        const key = [candidate.sdpMid, candidate.address, candidate.relatedPort].join('/');
        if (mapped && !sentMappings.has(key)) {
          sentMappings.add(key);
          announce(mapped);
          link.trace?.log('rtc.forwarded-candidate', { protocol: 'udp', port: candidate.relatedPort ?? undefined });
        }
      }

      const port = candidate.port;
      if (!owner || !mappingDelay || !requestMapping || candidate.type !== 'host' || candidate.protocol !== 'udp' ||
          !port || requestedPorts.has(port) || !candidate.address) return;
      const address = /^\d+(?:\.\d+){3}$/.test(candidate.address) ? candidate.address : undefined;
      if (!address && !/\.local\.?$/i.test(candidate.address)) return;
      requestedPorts.add(port);

      void mappingDelay.then(async () => {
        if (link.closed || link.opened || pc.connectionState === 'connected') return;
        const mapping = await requestMapping({ owner, port, address });
        if (!mapping || link.closed || link.opened) return;
        link.mappingAnnounced = true;
        announce(routerCandidate(candidate, mapping));
        link.trace?.log('rtc.router-candidate', { protocol: 'udp', server: mapping.method, port: mapping.port, relatedPort: port });
      }).catch(error => link.trace?.log('rtc.router-error', { error: failureKind(error) }));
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
      if (link.mappingOwner && !link.mappingAnnounced) window.lumenDesktop?.releaseRtcUdp?.(link.mappingOwner);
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
        if (msg.k === 'ready') {
          outgoing.ready = true;
          outgoing.turnWindow = link.mode === 'turn' && msg.ackEvery === TURN_ACK;
          const off = Number(msg.offset);
          if (Number.isFinite(off) && off > 0) outgoing.resumeOffset = Math.floor(off);
        }
        else if (msg.k === 'ack' && Number.isSafeInteger(msg.received) &&
            msg.received > outgoing.acknowledged && msg.received <= outgoing.sent) {
          if (outgoing.acknowledged === outgoing.resumeOffset && link.turn) {
            diagnostic('transfer.first-ack', { peer: link.peerId, transfer: outgoing.id, attempt: outgoing.attempt,
              mode: link.mode, sentBytes: outgoing.sent, ackBytes: msg.received });
          }
          outgoing.acknowledged = msg.received;
        }
        else if (msg.k === 'complete') outgoing.complete = true;
        else if (msg.k === 'abort') outgoing.error = String(msg.reason || '接收方无法接收文件').slice(0, 200);
        for (const wake of outgoing.waiters) wake();
      }
      const receiving = link.recv;
      if (msg?.k === 'abort' && receiving && receiving.meta.id === msg.id && (!receiving.flow || receiving.attempt === msg.attempt)) {
        this.failReceive(link, receiving, String(msg.reason || '发送方已中止传输').slice(0, 200));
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
        if (link.mode !== 'p2p' && !flow) return;
        if (link.turn && (link.turn.sender || meta.id !== link.turn.fileId || link.recv)) return;
        if (link.turn) window.clearTimeout(link.turnTimer);
        if (link.recv) this.failReceive(link, link.recv, '文件接收被中断');
        const recv: Recv = {
          meta, received: 0, written: 0, chunks: [], chunkBytes: 0,
          writer: this.hooks.onIncomingStart(link.peerId, meta, flow, link.mode),
          writing: Promise.resolve(), flow, attempt, failed: false, nextLogAt: Date.now() + 10_000, nextProgressAt: 0,
        };
        link.recv = recv;
        const fields = { direction: 'in', peer: link.peerId, transfer: meta.id, attempt, mode: link.mode, bytes: meta.size, flow };
        diagnostic('transfer.start', fields);
        void recv.writer.then((writer) => {
          if (flow && link.recv === recv && link.dc?.readyState === 'open') {
            const offset = writer.resumeOffset && writer.resumeOffset > 0 && writer.resumeOffset < meta.size ? writer.resumeOffset : 0;
            if (offset > 0) {
              recv.received = offset;
              recv.written = offset;
            }
            link.dc.send(JSON.stringify({ k: 'ready', id: meta.id, attempt,
              ackEvery: link.mode === 'turn' ? TURN_ACK : undefined, ...(offset > 0 ? { offset } : {}) }));
            diagnostic('transfer.ready', { ...fields, resumeOffset: offset || undefined });
          }
        }).catch((err) => this.failReceive(link, recv, errorText(err, '无法准备接收文件'), 'prepare-writer'));
      } else if (msg?.k === 'done' && link.recv) {
        const recv = link.recv;
        if (msg.id !== recv.meta.id || (recv.flow && msg.attempt !== recv.attempt)) return;
        if (recv.received !== recv.meta.size) {
          this.failReceive(link, recv, '数据不完整');
          return;
        }
        this.flushReceive(link, recv);
        recv.writing = recv.writing.then(async () => {
          if (recv.failed) return;
          const writer = await recv.writer;
          const result = await writer.finish();
          if (recv.failed) return;
          if (link.recv === recv) link.recv = null;
          this.hooks.onIncomingDone(link.peerId, recv.meta, result);
          if (recv.flow && link.dc?.readyState === 'open') {
            link.dc.send(JSON.stringify({ k: 'complete', id: recv.meta.id, attempt: recv.attempt }));
          }
          diagnostic('transfer.complete', { direction: 'in', peer: link.peerId, transfer: recv.meta.id,
            attempt: recv.attempt, mode: link.mode, writtenBytes: recv.written });
        });
        void recv.writing.catch((err) => this.failReceive(link, recv, errorText(err, '保存接收文件失败'), 'finish-writer'));
      }
      return;
    }

    // 二进制分片
    const recv = link.recv;
    if (!recv || recv.failed) return;
    const received = recv.received + data.byteLength;
    if (received > recv.meta.size) {
      this.failReceive(link, recv, '接收数据超出文件大小');
      return;
    }
    if (link.mode === 'live' && received - recv.written > FLOW_WINDOW + LIVE_CHUNK_SIZE) {
      this.failReceive(link, recv, '文件数据到达过快，请重试');
      return;
    }
    recv.chunks.push(data);
    recv.chunkBytes += data.byteLength;
    recv.received = received;
    const ackEvery = link.mode === 'turn' ? TURN_ACK : FLOW_WINDOW;
    if (recv.chunkBytes >= ackEvery || recv.received === recv.meta.size) this.flushReceive(link, recv);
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
      await writer.write(data.buffer);
      if (recv.failed) return;
      recv.written = written;
      if (Date.now() >= recv.nextLogAt) {
        recv.nextLogAt = Date.now() + 10_000;
        diagnostic('transfer.progress', { direction: 'in', peer: link.peerId, transfer: recv.meta.id,
          attempt: recv.attempt, mode: link.mode, bytes: recv.meta.size, writtenBytes: written });
      }
      // 确认与界面刷新分离，快速中继时无需每写入一小块就重绘消息列表。
      if (!link.turn || written === recv.meta.size || Date.now() >= recv.nextProgressAt) {
        this.hooks.onIncomingProgress(link.peerId, recv.meta.id, written, recv.meta.size);
        recv.nextProgressAt = Date.now() + 100;
      }
      if (recv.flow && link.dc?.readyState === 'open') {
        link.dc.send(JSON.stringify({ k: 'ack', id: recv.meta.id, attempt: recv.attempt, received: written }));
      }
    });
    void recv.writing.catch((err) => this.failReceive(link, recv, errorText(err, '写入接收文件失败'), 'write'));
  }

  private failReceive(link: FileLink, recv: Recv, reason: string, stage = 'receive'): void {
    if (recv.failed) return;
    recv.failed = true;
    diagnostic('transfer.failed', { direction: 'in', peer: link.peerId, transfer: recv.meta.id, attempt: recv.attempt,
      mode: link.mode, stage, error: failureKind(reason), bytes: recv.meta.size, receivedBytes: recv.received, writtenBytes: recv.written });
    if (link.recv === recv) link.recv = null;
    void recv.writing.catch(() => {}).then(() => recv.writer.then((writer) => writer.abort()).catch(() => {}));
    this.hooks.onIncomingError(link.peerId, recv.meta.id, reason);
    if (link.dc?.readyState === 'open') {
      try { link.dc.send(JSON.stringify({ k: 'abort', id: recv.meta.id, attempt: recv.attempt, reason })); } catch { /* 已断开 */ }
    }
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
      if (signal.kind === 'native-offer' || signal.kind === 'native-answer') return;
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

  cancelFile(id: string, reason = '传输已取消'): void {
    this.closeTurn(id);
    for (const link of [...this.links.values(), ...this.liveLinks.values()]) {
      link.queue = link.queue.filter((task) => task.id !== id);
      if (link.outgoing?.id === id) {
        link.outgoing.error = reason;
        for (const wake of link.outgoing.waiters) wake();
      }
    }
  }

  /** 取消一笔在接收中的文件：复用既有 abort 通道，落盘端丢弃半成品并通知发送方 */
  cancelIncoming(id: string): boolean {
    for (const link of [...this.links.values(), ...this.liveLinks.values()]) {
      if (link.recv?.meta.id === id) {
        this.failReceive(link, link.recv, '对方已取消接收');
        return true;
      }
    }
    return false;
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
      ? { kind: 'turn', fileId: turn.fileId, session: turn.session, data } : data);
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
  enqueue(peerId: string, mode: StreamMode, id: string, file: File, onProgress?: (s: number, t: number) => void, onError?: (reason: string) => void): void {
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
        const task = link.queue.shift()!;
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
      sent: 0, acknowledged: 0, turnWindow: false, complete: false, waiters: new Set(),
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
        mime: task.file.type || 'application/octet-stream', flow: 1, attempt: outgoing.attempt,
      }));
      stage = 'wait-ready';
      const flow = await this.waitOutgoing(link, outgoing, () => outgoing.ready, link.mode === 'p2p' ? 3000 : 15_000);
      diagnostic('transfer.ready', { ...fields, flow, windowBytes: outgoing.turnWindow ? TURN_WINDOW : FLOW_WINDOW });
      const total = task.file.size;
      if (link.mode !== 'p2p' && !flow) throw new Error('接收方未准备好，请确认对方在线后重试');
      if (!flow && total > LEGACY_MAX) {
        dc.send(JSON.stringify({ k: 'done', id: task.id, size: 0, attempt: outgoing.attempt }));
        throw new Error('接收方客户端版本过旧，请双方更新后重试大文件');
      }

      const resumeFrom = flow ? Math.min(outgoing.resumeOffset, total) : 0;
      sent = resumeFrom;
      let lastAck = resumeFrom;
      if (resumeFrom > 0) {
        outgoing.acknowledged = Math.max(outgoing.acknowledged, resumeFrom);
        task.onProgress?.(sent, total);
      }
      stage = 'stream';
      const source = resumeFrom > 0 ? task.file.slice(resumeFrom) : task.file;
      const reader = source.stream().getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);

          const chunkSize = link.mode === 'live' ? LIVE_CHUNK_SIZE : CHUNK_SIZE;
          for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
            const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
            await this.drain(dc);
            if (outgoing.error) throw new Error(outgoing.error);
            dc.send(slice);
            sent += slice.byteLength;
            outgoing.sent = sent;
            if (flow && (outgoing.turnWindow || sent - lastAck >= FLOW_WINDOW || sent === total)) {
              // 新版中继收到确认即补充数据，兼容旧端的整窗确认。文件尾必须全部确认。
              const maxPending = outgoing.turnWindow && sent < total ? TURN_WINDOW - 1 : 0;
              while (sent - outgoing.acknowledged > maxPending) {
                stage = 'wait-write-ack';
                const before = outgoing.acknowledged;
                if (!await this.waitOutgoing(link, outgoing, () => outgoing.acknowledged > before, 60_000)) {
                  throw new Error(link.turn ? 'TURN 中继超时，60 秒未收到新确认，请检查双方网络或改用实时转发'
                    : '等待接收确认超时，请检查双方网络并重试');
                }
                lastAck = outgoing.acknowledged;
                if (lastAck < total) task.onProgress?.(lastAck, total);
                if (Date.now() >= nextLogAt) {
                  nextLogAt = Date.now() + 10_000;
                  diagnostic('transfer.progress', { ...fields, sentBytes: sent, ackBytes: lastAck, buffered: dc.bufferedAmount });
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
      dc.send(JSON.stringify({ k: 'done', id: task.id, size: total, attempt: outgoing.attempt }));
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
      timer = setTimeout(() => finish(false), timeout);
      outgoing.waiters.add(wake);
      wake();
    });
  }

  private drain(dc: FileChannel): Promise<void> {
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
    if (link.mappingOwner) window.lumenDesktop?.releaseRtcUdp?.(link.mappingOwner);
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
