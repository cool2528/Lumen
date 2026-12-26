import { encodeLiveFrame, randomId } from '@sendshuttle/shared';
import { addressScope, diagnostic } from './diagnostics';
import type { TransferPhase } from './delivery';
import { DESKTOP_CONNECTION, ROOM_MODE } from './env';
import { nativeToken, type FileToken, type SendFile } from './fileSource';
import { nativeCandidate, rtcPorts } from './rtcPorts';
import { isEncryptedRelay, isMesh, isPreference, meshPlan, meshSupport, type MeshEngine, type MeshSupport } from './mesh';
import type { IncomingMeta, LinkDetailInfo, RtcHooks, RtcSignal, SignalData } from './rtc';
import type { nativeTurnServer } from './turn';

type Paired = 'quic' | MeshEngine;
type Engine = 'rtc' | Paired;
type MeshData = { kind: 'mesh'; hello: Record<string, unknown> };
type Tunnel = { kind: 'tunnel'; payload: string };
const TUNNEL_CHUNK = 20 * 1024;
const ROOM_TUNNEL = 'SST1';
const PUNCH_TUNNEL = 'SSP1';
type TurnServer = NonNullable<ReturnType<typeof nativeTurnServer>>;
type Turn = { fileId: string; session: string; sender: boolean };
type IceStats = {
  kind: 'stats'; family: number; localPort: number; remotePort: number; candidateType: string;
  remoteCandidateType: string; rttMs: number; bytesSent: number; bytesReceived: number;
  mapping4: string; mapping6: string; mappings4: number; mappings6: number; probes: number;
  pairs: number; failedPairs: number; checks: number; checkErrors: number;
  unreachable: number; requests: number; responses: number;
};
type QuicData = { kind: 'key'; key: number[] } | { kind: 'frame'; frame: number[] };
export type PendingState = 'queued' | 'preparing' | 'paused' | 'cancelled' | 'failed';
type LinkSignal = {
  kind: 'native-file'; v: 1 | 2; session: string; engine?: MeshEngine;
  op: 'request' | 'open' | 'signal' | 'reject' | 'close' | 'pending';
  data?: QuicData | MeshData;
  fileId?: string;
  state?: PendingState;
};
export type NativeSignal = LinkSignal | ({ kind: 'native-file'; v: 2; op: 'routes'; quic?: boolean } & Partial<MeshSupport>);
export type TrustedDevice = { name: string; fingerprint: string };
export type PairRequest = { peer: string; session: string; sas: string; fingerprint?: string; trustedName?: string; engine?: Paired };
type NativeEvent = { session: string } & (
  | IceStats
  | { kind: 'assisting' }
  | { kind: 'quic-stats'; rttMs: number; bytesSent: number; bytesReceived: number }
  | { kind: 'prepared'; id: string; reused: boolean }
  | { kind: 'window'; id: string; bytes: number }
  | { kind: 'pause'; id: string; paused: boolean }
  | { kind: 'state'; state: 'open'; elapsedMs: number }
  | { kind: 'signal'; data: RtcSignal | QuicData | MeshData | Tunnel }
  | { kind: 'pair'; sas: string; fingerprint?: string; trustedName?: string }
  | { kind: 'error'; reason: string }
  | { kind: 'incoming'; meta: IncomingMeta; offset: number }
  | ({ kind: 'phase'; direction: 'in' | 'out'; id: string } & TransferPhase)
  | { kind: 'progress'; direction: 'in' | 'out'; id: string; bytes: number; total: number }
  | { kind: 'received'; meta: IncomingMeta; token: string }
  | { kind: 'sent'; id: string; attempt: string }
  | { kind: 'failed'; direction: 'in' | 'out'; id: string; reason: string }
);
export interface NativeBridge {
  room(enabled: boolean): Promise<void>;
  tailnet?(action: 'login' | 'logout' | 'cancel'): Promise<{ authorized: boolean; warning?: string }>;
  devices?(forget?: string): Promise<TrustedDevice[]>;
  command(action: Record<string, unknown>): Promise<void>;
  listen(callback: (event: NativeEvent) => void): Promise<() => void>;
  listenFiles(callback: (files: FileToken[] | { error: string }) => void): Promise<() => void>;
  pick(): Promise<FileToken[]>;
  read(token: string, offset: number, length: number): Promise<ArrayBuffer>;
  stage(token: string): Promise<FileToken>;
  upload?(file: File, signal: AbortSignal): Promise<FileToken | null>;
}

type Hooks = RtcHooks & {
  roomSocket: (peer: string) => WebSocket | undefined;
  onNativeWaiting: (peer: string, id: string, state: PendingState) => boolean;
  onNativePhase: (peer: string, id: string, phase: TransferPhase, route: Engine | 'native-turn') => void;
  onPair: (pair: PairRequest) => void;
  onNativeStart: (peer: string, meta: IncomingMeta, offset: number, mode: 'p2p' | 'turn', route: Engine | 'native-turn') => void;
};
type Result = 'open' | 'unavailable' | 'denied' | 'ice-failed';
type Task = {
  id: string; attempt: string; file: SendFile;
  paused?: boolean; started?: boolean;
  phase: (phase: TransferPhase) => void;
  progress: (sent: number, total: number) => void; error: (reason: string) => void;
};

class Link {
  readonly queue: Task[] = [];
  readonly incoming = new Set<string>();
  readonly pending = new Set<string>();
  readonly waiting = new Set<string>();
  resolve!: (result: Result) => void;
  readonly ready = new Promise<Result>(resolve => { this.resolve = resolve; });
  commands = Promise.resolve();
  tunnelPending = 0;
  tunnelPrefix?: Uint8Array;
  timer?: number;
  trustTimer?: number;
  generation?: string;
  ports?: ReturnType<typeof rtcPorts>;
  port?: number;
  stats?: IceStats;
  readonly since = performance.now();
  turn?: Turn;
  retrying = false;
  started = false;
  assist = false;
  assisting = false;
  authenticating = false;
  confirmed = false;
  open = false;
  current?: Task;

  constructor(readonly peer: string, readonly engine: Engine, public session: string) {}

  // A paused QUIC file can yield its slot to another file. Its last events
  // may already be in flight when pause arrives.
  sending(id: string) {
    return this.current?.id === id ? this.current : this.queue.find(t => t.started && t.id === id);
  }

  remove(task: Task) {
    if (this.current === task) this.current = undefined;
    else this.queue.splice(this.queue.indexOf(task), 1);
  }
}

const reasonText = (reason: string, direction?: 'in' | 'out') => {
  switch (reason) {
    case 'browser-limit': return '浏览器接收文件上限为 200 MiB，请使用桌面端接收更大的文件';
    case 'disk': return '接收文件写入失败，请检查磁盘空间';
    case 'disk-full': return '接收方磁盘空间不足，请释放空间后重试';
    case 'source-changed': return '源文件已变化，请重新选择';
    case 'bad-offset': return '对方不支持校验续传，请更新客户端或重新发送';
    case 'integrity': return '文件完整性校验失败，请重新发送';
    case 'source': case 'quic-source': return '源文件读取失败，请重新选择';
    case 'authentication': case 'rejected': return '安全码未确认，已停止本次传输';
    case 'peer-abort': return direction === 'in' ? '对方已取消发送' : '对方已取消或无法接收文件';
    case 'peer-declined': return '对方已取消接收';
    case 'interrupted': return '发送方已中止传输';
    case 'cancelled': return '传输已取消';
    case 'timeout': return '等待对方确认超时，请重试';
    default: return '直连已中断，请重试';
  }
};

let roomChanges = Promise.resolve();
function changeRoom(bridge: NativeBridge, enabled: boolean): Promise<void> {
  const change = roomChanges.then(() => bridge.room(enabled));
  roomChanges = change.catch(() => {});
  return change;
}

export function desktopEngineEnabled(): boolean {
  const config = DESKTOP_CONNECTION;
  return !!(config?.nativeTransport && window.lumenDesktop?.transport && ROOM_MODE !== 'tailnet'
    && (config.nativeRtc || config.nativeQuic));
}

export class NativeTransport {
  readonly rtc = !!DESKTOP_CONNECTION?.nativeRtc;
  readonly quic = !!DESKTOP_CONNECTION?.nativeQuic;
  private readonly mesh = meshSupport(DESKTOP_CONNECTION, ROOM_MODE === 'cloud');
  private readonly remote = new Map<string, MeshSupport>();
  private readonly quicPeers = new Set<string>();
  private readonly announced = new Set<string>();
  private readonly bridge = window.lumenDesktop!.transport!;
  private readonly links = {
    rtc: new Map<string, Link>(), quic: new Map<string, Link>(),
    easytier: new Map<string, Link>(), tailscale: new Map<string, Link>(), akkio: new Map<string, Link>(),
    room: new Map<string, Link>(),
  };
  private readonly turns = new Map<string, Link>();
  private readonly sessions = new Map<string, Link>();
  private readonly scopes = new Map<string, string>();
  private unlisten?: () => void;
  private disposed = false;

  constructor(private self: string, private readonly hooks: Hooks) {}

  async init(): Promise<void> {
    const unlisten = await this.bridge.listen(event => this.event(event));
    if (this.disposed) return unlisten();
    this.unlisten = unlisten;
    await changeRoom(this.bridge, true);
  }

  setMyId(id: string): void {
    if (id === this.self) return;
    for (const link of [...this.sessions.values()]) this.close(link, 'identity-change');
    this.resetAnnouncements();
    this.self = id;
  }

  resetAnnouncements(): void {
    for (const link of this.links.room.values()) this.close(link, 'signaling');
    this.quicPeers.clear();
    this.remote.clear();
    this.announced.clear();
  }

  isOpen(peer: string, engine: Engine): boolean {
    return !!this.links[engine].get(peer)?.open;
  }

  // Older rooms strip nativeFiles from join. Send the capability directly
  // as well. Absence of tailscale means there is no embedded mesh support.
  announce(peer: string): void {
    if ((!this.mesh && !this.quic) || this.announced.has(peer)) return;
    if (this.hooks.sendSignal(peer, { kind: 'native-file', v: 2, op: 'routes', quic: this.quic, ...this.support(peer) })) {
      this.announced.add(peer);
    }
  }

  advertisedQuic(peer: string): boolean {
    return this.quic && this.quicPeers.has(peer);
  }

  private support(peer: string) {
    if (!this.mesh) return;
    const room = ROOM_MODE === 'cloud' && !!this.hooks.roomSocket(peer);
    return { ...this.mesh, room, assist: room };
  }

  plan(peer: string) {
    return meshPlan(this.self, peer, this.support(peer), this.remote.get(peer));
  }

  paired(peer: string): Paired | undefined {
    return (['quic', 'easytier', 'tailscale', 'akkio', 'room'] as const).find(engine => this.isOpen(peer, engine));
  }

  closeRoomPeer(peer: string): void {
    const link = this.links.room.get(peer);
    if (link) this.close(link, 'signaling');
  }

  // Separate room TLS frames from the temporary EasyTier discovery channel.
  // The helper tears down discovery before it opens the private file socket.
  receiveTunnel(peer: string, bytes: Uint8Array): boolean {
    const link = bytes[2] === PUNCH_TUNNEL.charCodeAt(2) ? this.links.easytier.get(peer) : this.links.room.get(peer);
    const prefix = link?.tunnelPrefix;
    if (!link || !prefix || !prefix.every((v, i) => bytes[i] === v)) return false;
    if (link.engine === 'easytier' && (link.authenticating || link.open)) return true;
    const body = bytes.subarray(prefix.length);
    if (!body.length || body.length > TUNNEL_CHUNK || link.tunnelPending >= (link.engine === 'room' ? 512 : 64)) {
      this.close(link, 'overloaded', true);
      return true;
    }
    link.tunnelPending++;
    this.command(link, { op: 'signal', data: { kind: 'tunnel', payload: btoa(String.fromCharCode(...body)) } });
    void link.commands.then(() => { link.tunnelPending--; });
    return true;
  }

  private sendTunnel(link: Link, payload: string): void {
    if (link.engine === 'easytier' && (link.authenticating || link.open)) return;
    const socket = this.hooks.roomSocket(link.peer);
    const prefix = link.tunnelPrefix;
    if (!prefix || !socket) return this.close(link, 'signaling');
    const encrypted = atob(payload);
    const packet = new Uint8Array(prefix.length + encrypted.length);
    packet.set(prefix);
    for (let i = 0; i < encrypted.length; i++) packet[prefix.length + i] = encrypted.charCodeAt(i);
    socket.send(encodeLiveFrame(link.peer, packet));
  }

  private create(peer: string, engine: Engine, id = randomId(16)): Link {
    const link = new Link(peer, engine, id);
    link.assist = (engine === 'easytier' || engine === 'quic') && !!this.remote.get(peer)?.assist && !!this.support(peer)?.assist;
    this.links[engine].set(peer, link);
    this.sessions.set(id, link);
    if (!this.scopes.has(peer)) this.scopes.set(peer, randomId(16));
    if (engine === 'rtc') this.hooks.onLinkState(peer, 'connecting');
    else if (isMesh(engine)) link.timer = window.setTimeout(() => this.close(link, 'mesh-timeout', true), link.assist ? 24_000 : 20_000);
    else link.timer = window.setTimeout(() => {
      if (link.open || link.authenticating) return;
      if (this.isOpen(peer, 'rtc')) this.close(link, 'pre-key-timeout', true);
      else link.timer = window.setTimeout(() => {
        if (!link.open && !link.authenticating) this.close(link, 'pre-key-timeout', true);
      }, 4500);
    }, 2500);
    return link;
  }

  // Tauri async invocations can finish out of order. Keep each generation's
  // create, key exchange, candidates, file commands and close in one chain.
  private command(link: Link, action: Record<string, unknown>): void {
    const session = link.session;
    link.commands = link.commands.then(async () => {
      if (this.sessions.get(session) === link || action.op === 'close') {
        await this.bridge.command({ ...action, session });
      }
    }).catch(() => this.close(link, 'bridge', true));
  }

  private start(link: Link, server?: TurnServer): void {
    link.started = true;
    if (link.engine === 'room' || (link.engine === 'easytier' && link.assist)) {
      const tag = link.engine === 'room' ? ROOM_TUNNEL : PUNCH_TUNNEL;
      link.tunnelPrefix = new TextEncoder().encode(tag + link.session);
    }
    const offer = link.turn ? link.turn.sender : this.self < link.peer;
    if (link.engine === 'rtc' && !link.turn) {
      if (offer) link.generation = link.session;
      link.ports = rtcPorts(candidate => this.rtcOut(link, { kind: 'ice', candidate }),
        () => !link.open && this.sessions.get(link.session) === link,
        (event, fields) => diagnostic(event, { ...fields, engine: 'native-rtc', peer: link.peer }));
    }
    this.command(link, { op: 'open', engine: link.engine, offer, scope: this.scopes.get(link.peer), assist: link.assist,
      turn: link.turn ? { fileId: link.turn.fileId, server } : undefined });
  }

  private rtcOut(link: Link, data: RtcSignal): void {
    const turn = link.turn;
    const signal: SignalData = turn
      ? { kind: 'turn', session: turn.session, fileId: turn.fileId, data }
      : { ...data, generation: link.generation };
    if (!this.hooks.sendSignal(link.peer, signal)) this.close(link, 'signaling');
  }

  private nativeSignal(link: Link, op: LinkSignal['op'], data?: QuicData | MeshData): void {
    const engine = isMesh(link.engine) ? link.engine : undefined;
    const ok = this.hooks.sendSignal(link.peer, { kind: 'native-file', v: engine ? 2 : 1, engine, session: link.session, op, data });
    if (!ok && op !== 'close' && op !== 'reject') this.close(link, 'signaling');
  }

  // Advisory only. The authenticated data channel takes over on the first
  // offer. A room notification can never accept a file or mark it delivered.
  private waitingState(link: Link, fileId: string, state: PendingState): void {
    if (link.engine === 'rtc') return;
    const engine = isMesh(link.engine) ? link.engine : undefined;
    this.hooks.sendSignal(link.peer,
      { kind: 'native-file', v: engine ? 2 : 1, engine, session: link.session, op: 'pending', fileId, state });
  }

  private event(event: NativeEvent): void {
    const link = this.sessions.get(event.session);
    if (!link) return;
    const { peer, engine } = link;
    switch (event.kind) {
      case 'assisting':
        link.assisting = true;
        diagnostic('native.punch', { peer, engine, elapsedMs: Math.round(performance.now() - link.since) });
        break;
      case 'signal': {
        if (event.data.kind === 'tunnel') {
          this.sendTunnel(link, event.data.payload);
        } else if (event.data.kind === 'key' || event.data.kind === 'frame' || event.data.kind === 'mesh') {
          this.nativeSignal(link, 'signal', event.data);
        } else {
          this.rtcOut(link, event.data);
          if (event.data.kind === 'ice') {
            const candidate = nativeCandidate(event.data.candidate, link.port);
            if (!candidate) break;
            if (candidate.type === 'host' && candidate.port) link.port = candidate.port;
            link.ports?.observe(candidate);
            diagnostic('native.ice', { peer, candidateType: candidate.type || 'unknown',
              scope: addressScope(candidate.address), route: link.turn ? 'turn' : 'direct' });
          }
        }
        break;
      }
      case 'window':
        diagnostic('transfer.window', { peer, transfer: event.id, windowBytes: event.bytes });
        break;
      case 'prepared':
        diagnostic('transfer.manifest', { peer, transfer: event.id, reused: event.reused });
        break;
      case 'quic-stats':
        if (link.open) this.hooks.onLinkDetail?.(peer, {
          engine: 'native-quic', protocol: 'QUIC / UDP', pairType: 'direct',
          rttMs: event.rttMs > 0 ? Math.round(event.rttMs * 10) / 10 : undefined,
          bytesSent: event.bytesSent, bytesReceived: event.bytesReceived,
        });
        break;
      case 'stats': {
        const previous = link.stats;
        link.stats = event;
        if (!previous || previous.pairs !== event.pairs || previous.failedPairs !== event.failedPairs
            || previous.mapping4 !== event.mapping4 || previous.mapping6 !== event.mapping6
            || previous.candidateType !== event.candidateType || !link.open) {
          diagnostic('native.ice-stats', { peer, family: event.family, route: link.turn ? 'turn' : 'direct',
            candidateType: event.candidateType, remoteCandidateType: event.remoteCandidateType,
            probes: event.probes, mappings4: event.mappings4, mappings6: event.mappings6,
            mapping4: event.mapping4, mapping6: event.mapping6, pairs: event.pairs, failedPairs: event.failedPairs,
            checks: event.checks, responses: event.responses, requests: event.requests,
            checkErrors: event.checkErrors, unreachable: event.unreachable, rttMs: event.rttMs });
        }
        if (link.open && !link.turn && !this.paired(peer)) this.detail(link);
        break;
      }
      case 'pair': {
        link.authenticating = true;
        link.confirmed = !!event.trustedName;
        window.clearTimeout(link.timer);
        link.timer = window.setTimeout(() => this.close(link, 'timeout', true), 125_000);
        const show = () => this.hooks.onPair({ peer, session: link.session, sas: event.sas, engine: engine === 'rtc' ? undefined : engine,
          fingerprint: event.fingerprint, trustedName: event.trustedName });
        // 如果只有本端记住了设备，仍需给对方查看本次安全码。
        if (event.trustedName) link.trustTimer = window.setTimeout(show, 900);
        else show();
        break;
      }
      case 'state':
        if (event.state !== 'open' || link.open) break;
        window.clearTimeout(link.timer);
        if (link.trustTimer) {
          window.clearTimeout(link.trustTimer);
          this.hooks.onPair({ peer, session: link.session, sas: '' });
        }
        link.open = true;
        if (!link.ports?.announced) link.ports?.release();
        link.resolve('open');
        if (link.turn) {
          this.hooks.onTurnState?.(link.turn.session, peer, true);
          link.timer = window.setTimeout(() => this.close(link, 'turn-idle'), 45_000);
        } else this.detail(link);
        diagnostic('native.open', { peer, engine, elapsedMs: event.elapsedMs,
          route: link.turn ? 'turn' : engine === 'tailscale' ? 'tailnet' : isEncryptedRelay(engine) ? 'relay' : 'direct' });
        break;
      case 'error':
        this.close(link, event.reason, true);
        break;
      case 'incoming':
        if (link.turn) window.clearTimeout(link.timer);
        link.pending.delete(event.meta.id);
        link.incoming.add(event.meta.id);
        this.hooks.onNativeStart(peer, event.meta, event.offset, link.turn ? 'turn' : 'p2p', link.turn ? 'native-turn' : engine);
        diagnostic('transfer.start', { peer, engine, direction: 'in', transfer: event.meta.id,
          bytes: event.meta.size, resumeOffset: event.offset });
        break;
      case 'phase': {
        const { stage, bytes, total, id } = event;
        if (event.direction === 'in') {
          if (stage === 'resuming') {
            if (link.turn) window.clearTimeout(link.timer);
            link.pending.delete(id);
            link.incoming.add(id);
          }
          if (link.incoming.has(id)) this.hooks.onNativePhase(peer, id, { stage, bytes, total }, link.turn ? 'native-turn' : engine);
        } else link.sending(id)?.phase({ stage, bytes, total });
        break;
      }
      case 'progress':
        if (event.direction === 'in') this.hooks.onIncomingProgress(peer, event.id, event.bytes, event.total);
        // The final byte ACK is not a commit. Only 'sent' counts as delivered.
        else if (event.bytes < event.total) link.sending(event.id)?.progress(event.bytes, event.total);
        break;
      case 'pause':
        if (link.incoming.has(event.id)) this.hooks.onIncomingPause?.(peer, event.id, event.paused);
        break;
      case 'received':
        link.incoming.delete(event.meta.id);
        this.hooks.onIncomingDone(peer, event.meta, { onDisk: true, diskToken: event.token });
        diagnostic('transfer.complete', { peer, engine, transfer: event.meta.id, direction: 'in', bytes: event.meta.size });
        if (link.turn) link.timer = window.setTimeout(() => this.close(link, 'turn-ended'), 5000);
        break;
      case 'sent': {
        const task = link.sending(event.id);
        if (task?.id !== event.id || task.attempt !== event.attempt) break;
        link.remove(task);
        task.progress(task.file.size, task.file.size);
        diagnostic('transfer.complete', { peer, engine, transfer: event.id, direction: 'out', bytes: task.file.size });
        this.pump(link);
        break;
      }
      case 'failed':
        diagnostic('transfer.failed', { peer, engine, transfer: event.id, direction: event.direction, reason: event.reason });
        if (event.direction === 'in') {
          link.pending.delete(event.id);
          link.incoming.delete(event.id);
          this.hooks.onIncomingError(peer, event.id, reasonText(event.reason, event.direction), event.reason === 'peer-abort');
        } else {
          const task = link.sending(event.id);
          if (!task) break;
          link.remove(task);
          this.waitingState(link, event.id, 'failed');
          task.error(reasonText(event.reason, event.direction));
          this.pump(link);
        }
        if (link.turn) this.close(link, 'turn-failed');
        break;
    }
  }

  private detail(link: Link): void {
    const stats = link.stats;
    const ice: LinkDetailInfo = stats ? {
      candidateType: stats.candidateType, remoteCandidateType: stats.remoteCandidateType,
      localPort: stats.localPort || undefined, remotePort: stats.remotePort || undefined,
      family: stats.family || undefined, rttMs: stats.rttMs || undefined,
      bytesSent: stats.bytesSent, bytesReceived: stats.bytesReceived,
      natProfile: stats.family === 6 ? stats.mapping6 : stats.mapping4,
    } : {};
    this.hooks.onLinkState(link.peer, 'open');
    this.hooks.onLinkDetail?.(link.peer, {
      engine: isMesh(link.engine) ? link.engine : link.engine === 'rtc' ? 'native-rtc' : 'native-quic',
      assisted: link.assisting,
      protocol: link.engine === 'room' ? 'TLS 1.3 / WebSocket'
        : isMesh(link.engine) ? 'TLS 1.3 / TCP' : link.engine === 'rtc' ? 'SCTP / DTLS / UDP' : 'QUIC / UDP',
      pairType: link.engine === 'tailscale' ? undefined : isEncryptedRelay(link.engine) ? 'relay' : 'direct', ...ice,
    });
  }

  connect(peer: string): Link {
    const current = this.links.rtc.get(peer);
    if (current) return current;
    const link = this.create(peer, 'rtc');
    this.start(link);
    if (this.self > peer) this.hooks.sendSignal(peer, { kind: 'start' });
    return link;
  }

  rtcSignal(peer: string, data: RtcSignal): void {
    if (data.kind === 'reset') {
      const current = this.links.rtc.get(peer);
      if (current?.retrying && !current.open) return;
      if (current) this.close(current, 'reset');
      this.connect(peer);
      return;
    }
    if (!['start', 'offer', 'answer', 'ice'].includes(data.kind)) return;
    const link = this.connect(peer);
    if (data.kind === 'start') return;
    if (data.generation) {
      if (typeof data.generation !== 'string' || !/^[a-z0-9]{16}$/.test(data.generation)
        || (link.generation && data.generation !== link.generation)) return;
      if (data.kind === 'offer') link.generation = data.generation;
    }
    this.command(link, { op: 'signal', data });
  }

  async waitRtc(peer: string, timeout: number, retry = false): Promise<boolean> {
    const prev = this.links.rtc.get(peer);
    if (prev?.open) return true;
    if (retry && !prev?.retrying) {
      if (prev) this.close(prev, 'retry');
      this.hooks.sendSignal(peer, { kind: 'reset' });
    }
    const link = this.connect(peer);
    if (retry) link.retrying = true;
    let timer = 0;
    const expired = new Promise<Result>(resolve => { timer = window.setTimeout(() => resolve('unavailable'), timeout); });
    const result = await Promise.race([link.ready, expired]);
    window.clearTimeout(timer);
    if (retry) link.retrying = false;
    return result === 'open' && link.open;
  }

  private offerPaired(link: Link): void {
    this.nativeSignal(link, 'open');
    if (this.sessions.has(link.session)) this.start(link);
  }

  async waitPaired(peer: string, fileId: string, engine: Paired): Promise<Result> {
    let link = this.links[engine].get(peer);
    if (!link) {
      link = this.create(peer, engine);
      if (this.self < peer) this.offerPaired(link);
      else this.nativeSignal(link, 'request');
    }
    link.waiting.add(fileId);
    const result = await link.ready;
    link.waiting.delete(fileId);
    return result === 'open' && !link.open ? 'denied' : result;
  }

  receive(peer: string, signal: NativeSignal): void {
    if (signal.op === 'routes') {
      if (signal.v !== 2) return;
      if (signal.quic === true) this.quicPeers.add(peer);
      else this.quicPeers.delete(peer);
      if (this.mesh && typeof signal.tailscale === 'boolean') {
        this.remote.set(peer, { tailscale: signal.tailscale, room: signal.room === true, assist: signal.assist === true && signal.room === true,
          prefer: isPreference(signal.prefer) ? signal.prefer : undefined });
      } else this.remote.delete(peer);
      diagnostic('native.routes', { peer, quic: this.advertisedQuic(peer), easytier: this.remote.has(peer),
        tailscale: !!(this.mesh?.tailscale && this.remote.get(peer)?.tailscale),
        encryptedRoom: !!(this.support(peer)?.room && this.remote.get(peer)?.room),
        assist: !!(this.support(peer)?.assist && this.remote.get(peer)?.assist),
        akkio: this.mesh?.prefer === 'akkio' && this.remote.get(peer)?.prefer === 'akkio' });
      this.announce(peer);
      return;
    }
    const { op, session, data } = signal;
    if (typeof session !== 'string' || !/^[a-z0-9]{16}$/.test(session)) return;
    const engine = signal.v === 1 ? 'quic' : signal.engine;
    if (engine === 'quic') {
      if (signal.v !== 1 || !this.quic) return;
    } else {
      if (signal.v !== 2 || !isMesh(engine) || !this.mesh || !this.remote.has(peer)) return;
      if (engine === 'akkio' && this.plan(peer).first !== 'akkio') return;
      if (engine === 'room' && !this.plan(peer).backups.includes('room')) return;
      if (engine === 'tailscale' && (!this.mesh.tailscale || !this.remote.get(peer)?.tailscale)) return;
    }
    let link = this.links[engine].get(peer);
    if (this.sessions.has(session) && this.sessions.get(session) !== link) return;
    if (op === 'request' && this.self < peer) {
      if (!link) this.offerPaired(this.create(peer, engine, session));
    } else if (op === 'open' && peer < this.self) {
      if (link?.started) return;
      if (!link) link = this.create(peer, engine, session);
      // Simultaneous sends converge on the lower peer ID's generation.
      if (link.session !== session) {
        this.sessions.delete(link.session);
        link.session = session;
        this.sessions.set(session, link);
      }
      this.start(link);
    } else if (link && link.session === session) {
      if (op === 'reject' || op === 'close') return this.close(link, op === 'reject' ? 'rejected' : 'closed');
      if (op === 'pending') {
        const { fileId, state } = signal;
        if (!fileId || !/^[a-z0-9]{12}$/.test(fileId) || !state || link.incoming.has(fileId)
          || !['queued','preparing','paused','cancelled','failed'].includes(state)) return;
        if (this.hooks.onNativeWaiting(peer, fileId, state)) {
          if (state === 'cancelled' || state === 'failed') link.pending.delete(fileId);
          else link.pending.add(fileId);
        }
        return;
      }
      if (op !== 'signal' || !link.started || !data) return;
      if (isMesh(engine)) {
        if (data.kind === 'mesh' && !link.authenticating && !link.open) this.command(link, { op: 'signal', data });
        return;
      }
      if (data.kind === 'key' && !link.authenticating) {
        link.authenticating = true;
        window.clearTimeout(link.timer);
        const authenticating = link;
        link.timer = window.setTimeout(() => this.close(authenticating, 'timeout', true), 20_000);
      }
      else if (data.kind !== 'frame') return;
      this.command(link, { op: 'signal', data });
    }
  }

  confirm(session: string, accept: boolean, remember?: string): void {
    const link = this.sessions.get(session);
    if (!link || link.engine === 'rtc' || !link.authenticating) return;
    if (!accept) return this.close(link, 'rejected', true);
    link.confirmed = true;
    this.hooks.onPair({ peer: link.peer, session, sas: '' });
    this.command(link, { op: 'confirm', accept, remember });
  }

  private createTurn(peer: string, turn: Turn, server?: TurnServer): Link {
    const link = new Link(peer, 'rtc', randomId(16));
    link.turn = turn;
    if (!this.scopes.has(peer)) this.scopes.set(peer, randomId(16));
    this.turns.set(peer + '/' + turn.fileId, link);
    this.sessions.set(link.session, link);
    link.timer = window.setTimeout(() => this.close(link, 'turn-timeout'), 20_000);
    this.start(link, server);
    return link;
  }

  async waitTurnOpen(peer: string, fileId: string, server: TurnServer): Promise<boolean> {
    if (this.turns.has(peer + '/' + fileId)) return false;
    const link = this.createTurn(peer, { fileId, session: randomId(16), sender: true }, server);
    return await link.ready === 'open' && link.open;
  }

  turnSignal(peer: string, signal: Extract<SignalData, { kind: 'turn' }>): boolean {
    const { session, fileId, data } = signal;
    if (typeof session !== 'string' || !/^[a-z0-9]{16}$/.test(session)
        || typeof fileId !== 'string' || !/^[a-z0-9]{12}$/.test(fileId) || !data) return true;
    let link = this.turns.get(peer + '/' + fileId);
    if (data.kind === 'offer') {
      if (link?.turn?.sender || link?.turn?.session === session || typeof data.sdp !== 'string') return true;
      if (link) this.close(link, 'turn-retry');
      if ([...this.turns.values()].filter(item => item.peer === peer && !item.turn?.sender).length >= 4) return true;
      link = this.createTurn(peer, { fileId, session, sender: false });
    } else if (!link || link.turn?.session !== session) return false;
    else if (data.kind !== 'ice' && !(link.turn.sender && data.kind === 'answer')) return true;
    this.command(link, { op: 'signal', data });
    return true;
  }

  closeTurn(id: string): void {
    for (const link of this.turns.values()) {
      if (link.turn?.sender && link.turn.fileId === id) this.close(link, 'turn-ended');
    }
  }

  enqueue(peer: string, engine: Engine | 'native-turn', id: string, file: SendFile,
    progress: Task['progress'], error: Task['error'], phase: Task['phase']): void {
    const link = engine === 'native-turn' ? this.turns.get(peer + '/' + id) : this.links[engine].get(peer);
    if (!link?.open) return error(reasonText('closed'));
    if (link.turn) window.clearTimeout(link.timer);
    if (link.current) {
      phase({ stage: 'queued', bytes: 0, total: file.size });
      this.waitingState(link, id, 'queued');
    }
    link.queue.push({ id, file, attempt: randomId(16), progress, error, phase });
    this.pump(link);
  }

  private pump(link: Link): void {
    if (link.current || !link.open) return;
    const index = link.queue.findIndex(task => !task.paused);
    if (index === -1) return;
    const [task] = link.queue.splice(index, 1);
    link.current = task;
    const { file, id, attempt } = task;
    this.waitingState(link, id, 'preparing');
    if (task.started) {
      this.command(link, { op: 'pause', id, paused: false });
      return;
    }
    void nativeToken(file).then(token => {
      // 暂存完成前暂停又恢复，会有两个回调等待同一个令牌。
      if (link.current !== task || task.started || !link.open) return;
      const meta = { id, name: file.name.slice(0, 180), size: file.size, mime: file.type || 'application/octet-stream' };
      diagnostic('transfer.start', { peer: link.peer, engine: link.engine, transfer: id, direction: 'out', bytes: file.size });
      task.started = true;
      this.command(link, { op: 'send', token, meta, attempt });
      if (task.paused) this.command(link, { op: 'pause', id, paused: true });
    }).catch(error => {
      if (link.current !== task) return;
      link.current = undefined;
      this.waitingState(link, id, 'failed');
      task.error(String(error).includes('磁盘空间') ? '本机暂存文件失败，请检查磁盘空间' : reasonText('source'));
      this.pump(link);
    });
  }

  pause(id: string, paused: boolean): void {
    for (const link of this.sessions.values()) {
      const task = link.current?.id === id ? link.current : link.queue.find(t => t.id === id);
      if (!task) continue;
      task.paused = paused;
      if (link.engine === 'quic') {
        this.waitingState(link, id, paused ? 'paused' : link.current && link.current !== task ? 'queued' : 'preparing');
        if (task !== link.current) {
          if (!paused) this.pump(link);
          continue;
        }
        if (paused) {
          if (task.started) this.command(link, { op: 'pause', id, paused: true });
          link.current = undefined;
          link.queue.unshift(task);
          this.pump(link);
          continue;
        }
      }
      if (task.started) this.command(link, { op: 'pause', id, paused });
      else if (!paused) this.pump(link);
    }
  }

  isReceivingQuic(peer: string, id: string): boolean {
    const link = this.links.quic.get(peer);
    return !!link && (link.pending.has(id) || link.incoming.has(id));
  }

  /** QUIC 的取消只接受已经认证的通道事件。 */
  cancelIncoming(peer: string, id: string, route?: Engine | 'native-turn'): void {
    const turn = this.turns.get(peer + '/' + id);
    const link = route && route !== 'native-turn' ? this.links[route].get(peer)
      : turn ?? [this.links.rtc, this.links.easytier, this.links.tailscale, this.links.akkio, this.links.room]
        .map(m => m.get(peer)).find(l => l?.incoming.has(id));
    if (link?.incoming.has(id)) this.command(link, { op: 'cancel', id, discard: true });
    else if (link?.turn && !link.turn.sender) this.close(link, 'cancelled');
  }

  cancel(id: string, discard: boolean): void {
    for (const link of this.sessions.values()) {
      if (link.turn?.fileId === id && !link.current && !link.incoming.size) {
        this.close(link, 'cancelled');
        continue;
      }
      if (link.engine !== 'rtc' && link.waiting.delete(id) && !link.waiting.size && !link.open) {
        this.close(link, 'cancelled', true);
        continue;
      }
      link.pending.delete(id);
      const task = link.current?.id === id ? link.current : link.queue.find(t => t.id === id);
      if (task?.started || link.incoming.has(id)) {
        this.command(link, { op: 'cancel', id, discard });
      }
      if (task) {
        this.waitingState(link, id, 'cancelled');
        link.remove(task);
        if (link.turn) {
          // Remove the relay indicator now, but let the in-band abort drain for older receivers.
          this.hooks.onTurnState?.(link.turn.session, link.peer, false);
          link.timer = window.setTimeout(() => this.close(link, 'turn-idle'), 45_000);
        }
        this.pump(link);
      }
    }
  }

  private close(link: Link, reason: string, notify = false): void {
    if (this.sessions.get(link.session) !== link) return;
    this.sessions.delete(link.session);
    const { peer, engine } = link;
    if (link.turn) {
      this.turns.delete(peer + '/' + link.turn.fileId);
      this.hooks.onTurnState?.(link.turn.session, peer, false);
    } else this.links[engine].delete(peer);
    window.clearTimeout(link.timer);
    window.clearTimeout(link.trustTimer);
    link.ports?.release();
    // Only a locally reported ICE failure after confirmation can retry with
    // a fresh mutually verified route. A room message cannot grant this.
    const iceFailed = engine === 'quic' && !link.open && link.confirmed && reason === 'ice';
    const denied = !iceFailed && (link.authenticating || ['authentication', 'rejected', 'cancelled'].includes(reason));
    if (engine !== 'rtc') {
      // The other endpoint must reach its own ICE verdict. Closing its
      // pending authenticated session here would mask that local verdict.
      if (notify && !iceFailed) this.nativeSignal(link, denied ? 'reject' : 'close');
      this.hooks.onPair({ peer, session: link.session, sas: '' });
    }
    link.open = false;
    link.resolve(denied ? 'denied' : iceFailed ? 'ice-failed' : 'unavailable');
    if (link.started) this.command(link, { op: 'close' });
    for (const id of link.pending) this.hooks.onNativeWaiting(peer, id, 'failed');
    for (const id of link.incoming) this.hooks.onIncomingError(peer, id, reasonText(reason));
    if (link.current) link.current.error(reasonText(reason));
    for (const task of link.queue) task.error(reasonText(reason));
    if (!link.turn) {
      const other = this.links[this.paired(peer) ?? 'rtc'].get(peer);
      if (other?.open) this.detail(other);
      else this.hooks.onLinkState(peer, 'closed');
    }
    diagnostic('native.close', { peer, engine, reason, elapsedMs: Math.round(performance.now() - link.since),
      route: link.turn ? 'turn' : engine === 'tailscale' ? 'tailnet' : isEncryptedRelay(engine) ? 'relay' : 'direct' });
  }

  destroy(peer: string): void {
    this.announced.delete(peer);
    this.quicPeers.delete(peer);
    this.remote.delete(peer);
    for (const link of this.turns.values()) if (link.peer === peer) this.close(link, 'peer-left');
    for (const links of Object.values(this.links)) {
      const link = links.get(peer);
      if (link) this.close(link, 'peer-left');
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unlisten?.();
    for (const link of [...this.sessions.values()]) this.close(link, 'leave');
    void changeRoom(this.bridge, false).catch(() => {});
  }
}
