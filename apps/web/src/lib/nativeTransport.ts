import { randomId } from '@lumen/shared';
import { diagnostic } from './diagnostics';
import { DESKTOP_CONNECTION } from './env';
import { nativeToken, type FileToken, type SendFile } from './fileSource';
import { rtcPorts } from './rtcPorts';
import type { IncomingMeta, RtcHooks, RtcSignal } from './rtc';

type Engine = 'rtc' | 'quic';
type QuicData = { kind: 'key'; key: number[] } | { kind: 'frame'; frame: number[] };
export type NativeSignal = {
  kind: 'native-file'; v: 1; session: string;
  op: 'request' | 'open' | 'signal' | 'reject' | 'close';
  data?: QuicData;
};
export type PairRequest = { peer: string; session: string; sas: string };
type NativeEvent = { session: string } & (
  | { kind: 'state'; state: 'open'; elapsedMs: number }
  | { kind: 'signal'; data: RtcSignal | QuicData }
  | { kind: 'pair'; sas: string }
  | { kind: 'error'; reason: string }
  | { kind: 'incoming'; meta: IncomingMeta; offset: number }
  | { kind: 'progress'; direction: 'in' | 'out'; id: string; bytes: number; total: number }
  | { kind: 'received'; meta: IncomingMeta; token: string }
  | { kind: 'sent'; id: string; attempt: string }
  | { kind: 'failed'; direction: 'in' | 'out'; id: string; reason: string }
);
export interface NativeBridge {
  room(enabled: boolean): Promise<void>;
  command(action: Record<string, unknown>): Promise<void>;
  listen(callback: (event: NativeEvent) => void): Promise<() => void>;
  listenFiles(callback: (files: FileToken[] | { error: string }) => void): Promise<() => void>;
  pick(): Promise<FileToken[]>;
  read(token: string, offset: number, length: number): Promise<ArrayBuffer>;
  stage(token: string): Promise<FileToken>;
}

type Hooks = RtcHooks & {
  onPair: (pair: PairRequest) => void;
  onNativeStart: (peer: string, meta: IncomingMeta, offset: number) => void;
};
type Result = 'open' | 'unavailable' | 'denied';
type Task = {
  id: string; attempt: string; file: SendFile;
  progress: (sent: number, total: number) => void; error: (reason: string) => void;
};

class Link {
  readonly queue: Task[] = [];
  readonly incoming = new Map<string, IncomingMeta>();
  readonly waiting = new Set<string>();
  resolve!: (result: Result) => void;
  readonly ready = new Promise<Result>(resolve => { this.resolve = resolve; });
  commands = Promise.resolve();
  timer?: number;
  generation?: string;
  ports?: ReturnType<typeof rtcPorts>;
  retrying = false;
  started = false;
  authenticating = false;
  open = false;
  current?: Task;

  constructor(readonly peer: string, readonly engine: Engine, public session: string) {}
}

const reasonText = (reason: string) => {
  switch (reason) {
    case 'browser-limit': return '浏览器接收文件上限为 200 MiB，请使用桌面端接收更大的文件';
    case 'disk': return '接收文件写入失败，请检查磁盘空间';
    case 'disk-full': return '接收方磁盘空间不足，请释放空间后重试';
    case 'source-changed': return '源文件已变化，请重新选择';
    case 'bad-offset': return '对方不支持校验续传，请更新客户端或重新发送';
    case 'integrity': return '文件完整性校验失败，请重新发送';
    case 'source': case 'quic-source': return '源文件读取失败，请重新选择';
    case 'authentication': case 'rejected': return '安全码未确认，已停止本次传输';
    case 'peer-abort': return '对方已取消或无法接收文件';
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
  return !!(config?.nativeTransport && window.lumenDesktop?.transport && config.mode !== 'tailnet'
    && (config.nativeRtc || config.nativeQuic));
}

export class NativeTransport {
  readonly rtc = !!DESKTOP_CONNECTION?.nativeRtc;
  readonly quic = !!DESKTOP_CONNECTION?.nativeQuic;
  private readonly bridge = window.lumenDesktop!.transport!;
  private readonly links = { rtc: new Map<string, Link>(), quic: new Map<string, Link>() };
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
    this.self = id;
  }

  isOpen(peer: string, engine: Engine): boolean {
    return !!this.links[engine].get(peer)?.open;
  }

  private create(peer: string, engine: Engine, id = randomId(16)): Link {
    const link = new Link(peer, engine, id);
    this.links[engine].set(peer, link);
    this.sessions.set(id, link);
    if (!this.scopes.has(peer)) this.scopes.set(peer, randomId(16));
    if (engine === 'rtc') this.hooks.onLinkState(peer, 'connecting');
    else link.timer = window.setTimeout(() => {
      if (!link.open) this.close(link, 'timeout', true);
    }, 10_000);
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

  private start(link: Link): void {
    link.started = true;
    const offer = this.self < link.peer;
    if (link.engine === 'rtc') {
      if (offer) link.generation = link.session;
      link.ports = rtcPorts(candidate => this.rtcOut(link, { kind: 'ice', candidate }),
        () => !link.open && this.sessions.get(link.session) === link,
        (event, fields) => diagnostic(event, { ...fields, engine: 'native-rtc', peer: link.peer }));
    }
    this.command(link, { op: 'open', engine: link.engine, offer, scope: this.scopes.get(link.peer) });
  }

  private rtcOut(link: Link, data: RtcSignal): void {
    if (!this.hooks.sendSignal(link.peer, { ...data, generation: link.generation })) this.close(link, 'signaling');
  }

  private nativeSignal(link: Link, op: NativeSignal['op'], data?: QuicData): void {
    const ok = this.hooks.sendSignal(link.peer, { kind: 'native-file', v: 1, session: link.session, op, data });
    if (!ok && op !== 'close' && op !== 'reject') this.close(link, 'signaling');
  }

  private event(event: NativeEvent): void {
    const link = this.sessions.get(event.session);
    if (!link) return;
    const { peer, engine } = link;
    switch (event.kind) {
      case 'signal': {
        if (event.data.kind === 'key' || event.data.kind === 'frame') {
          this.nativeSignal(link, 'signal', event.data);
        } else {
          this.rtcOut(link, event.data);
          if (link.ports && event.data.kind === 'ice' && typeof RTCIceCandidate !== 'undefined') {
            link.ports.observe(new RTCIceCandidate(event.data.candidate));
          }
        }
        break;
      }
      case 'pair':
        link.authenticating = true;
        window.clearTimeout(link.timer);
        link.timer = window.setTimeout(() => this.close(link, 'timeout', true), 125_000);
        this.hooks.onPair({ peer, session: link.session, sas: event.sas });
        break;
      case 'state':
        if (event.state !== 'open' || link.open) break;
        window.clearTimeout(link.timer);
        link.open = true;
        if (!link.ports?.announced) link.ports?.release();
        link.resolve('open');
        this.detail(link);
        diagnostic('native.open', { peer, engine, elapsedMs: event.elapsedMs, route: 'direct' });
        break;
      case 'error':
        this.close(link, event.reason, true);
        break;
      case 'incoming':
        link.incoming.set(event.meta.id, event.meta);
        this.hooks.onNativeStart(peer, event.meta, event.offset);
        diagnostic('transfer.start', { peer, engine, direction: 'in', transfer: event.meta.id,
          bytes: event.meta.size, resumeOffset: event.offset });
        break;
      case 'progress':
        if (event.direction === 'in') this.hooks.onIncomingProgress(peer, event.id, event.bytes, event.total);
        // The final byte ACK is not a commit. Only 'sent' counts as delivered.
        else if (link.current?.id === event.id && event.bytes < event.total) link.current.progress(event.bytes, event.total);
        break;
      case 'received':
        link.incoming.delete(event.meta.id);
        this.hooks.onIncomingDone(peer, event.meta, { onDisk: true, diskToken: event.token });
        diagnostic('transfer.complete', { peer, engine, transfer: event.meta.id, direction: 'in', bytes: event.meta.size });
        break;
      case 'sent': {
        const task = link.current;
        if (task?.id !== event.id || task.attempt !== event.attempt) break;
        link.current = undefined;
        task.progress(task.file.size, task.file.size);
        diagnostic('transfer.complete', { peer, engine, transfer: event.id, direction: 'out', bytes: task.file.size });
        this.pump(link);
        break;
      }
      case 'failed':
        diagnostic('transfer.failed', { peer, engine, transfer: event.id, direction: event.direction, reason: event.reason });
        if (event.direction === 'in') {
          link.incoming.delete(event.id);
          this.hooks.onIncomingError(peer, event.id, reasonText(event.reason));
        } else if (link.current?.id === event.id) {
          const task = link.current;
          link.current = undefined;
          task.error(reasonText(event.reason));
          this.pump(link);
        }
        break;
    }
  }

  private detail(link: Link): void {
    this.hooks.onLinkState(link.peer, 'open');
    this.hooks.onLinkDetail?.(link.peer, {
      engine: link.engine === 'rtc' ? 'native-rtc' : 'native-quic',
      protocol: link.engine === 'rtc' ? 'SCTP / DTLS / UDP' : 'QUIC / UDP', pairType: 'direct',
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

  private offerQuic(link: Link): void {
    this.nativeSignal(link, 'open');
    if (this.sessions.has(link.session)) this.start(link);
  }

  async waitQuic(peer: string, fileId: string): Promise<Result> {
    let link = this.links.quic.get(peer);
    if (!link) {
      link = this.create(peer, 'quic');
      if (this.self < peer) this.offerQuic(link);
      else this.nativeSignal(link, 'request');
    }
    link.waiting.add(fileId);
    const result = await link.ready;
    link.waiting.delete(fileId);
    return result === 'open' && !link.open ? 'denied' : result;
  }

  quicSignal(peer: string, signal: NativeSignal): void {
    const { op, session, data } = signal;
    if (!this.quic || signal.v !== 1 || typeof session !== 'string' || !/^[a-z0-9]{16}$/.test(session)) return;
    let link = this.links.quic.get(peer);
    if (this.sessions.has(session) && this.sessions.get(session) !== link) return;
    if (op === 'request' && this.self < peer) {
      if (!link) this.offerQuic(this.create(peer, 'quic', session));
    } else if (op === 'open' && peer < this.self) {
      if (link?.started) return;
      if (!link) link = this.create(peer, 'quic', session);
      // Simultaneous sends converge on the lower peer ID's generation.
      if (link.session !== session) {
        this.sessions.delete(link.session);
        link.session = session;
        this.sessions.set(session, link);
      }
      this.start(link);
    } else if (link && link.session === session) {
      if (op === 'reject' || op === 'close') return this.close(link, op === 'reject' ? 'rejected' : 'closed');
      if (op !== 'signal' || !link.started || !data) return;
      if (data.kind === 'key') link.authenticating = true;
      else if (data.kind !== 'frame') return;
      this.command(link, { op: 'signal', data });
    }
  }

  confirm(session: string, accept: boolean): void {
    const link = this.sessions.get(session);
    if (!link || link.engine !== 'quic') return;
    if (!accept) return this.close(link, 'rejected', true);
    this.hooks.onPair({ peer: link.peer, session, sas: '' });
    this.command(link, { op: 'confirm', accept });
  }

  enqueue(peer: string, engine: Engine, id: string, file: SendFile, progress: Task['progress'], error: Task['error']): void {
    const link = this.links[engine].get(peer);
    if (!link?.open) return error(reasonText('closed'));
    link.queue.push({ id, file, attempt: randomId(16), progress, error });
    this.pump(link);
  }

  private pump(link: Link): void {
    if (link.current || !link.open) return;
    const task = link.queue.shift();
    if (!task) return;
    link.current = task;
    const { file, id, attempt } = task;
    void nativeToken(file).then(token => {
      if (link.current !== task || !link.open) return;
      const meta = { id, name: file.name.slice(0, 180), size: file.size, mime: file.type || 'application/octet-stream' };
      diagnostic('transfer.start', { peer: link.peer, engine: link.engine, transfer: id, direction: 'out', bytes: file.size });
      this.command(link, { op: 'send', token, meta, attempt });
    }).catch(() => {
      if (link.current !== task) return;
      link.current = undefined;
      task.error(reasonText('source'));
      this.pump(link);
    });
  }

  cancel(id: string, discard: boolean): void {
    for (const link of this.sessions.values()) {
      if (link.engine === 'quic' && link.waiting.delete(id) && !link.waiting.size && !link.open) {
        this.close(link, 'cancelled', true);
        continue;
      }
      const index = link.queue.findIndex(t => t.id === id);
      if (index >= 0) link.queue.splice(index, 1);
      if (link.current?.id === id || link.incoming.has(id)) {
        this.command(link, { op: 'cancel', id, discard });
        if (link.current?.id === id) {
          link.current = undefined;
          this.pump(link);
        }
      }
    }
  }

  private close(link: Link, reason: string, notify = false): void {
    if (this.sessions.get(link.session) !== link) return;
    this.sessions.delete(link.session);
    const { peer, engine } = link;
    this.links[engine].delete(peer);
    window.clearTimeout(link.timer);
    link.ports?.release();
    const denied = link.authenticating || ['authentication', 'rejected', 'cancelled'].includes(reason);
    if (engine === 'quic') {
      if (notify) this.nativeSignal(link, denied ? 'reject' : 'close');
      this.hooks.onPair({ peer, session: link.session, sas: '' });
    }
    link.open = false;
    link.resolve(denied ? 'denied' : 'unavailable');
    if (link.started) this.command(link, { op: 'close' });
    for (const id of link.incoming.keys()) this.hooks.onIncomingError(peer, id, reasonText(reason));
    if (link.current) link.current.error(reasonText(reason));
    for (const task of link.queue) task.error(reasonText(reason));
    const other = this.links[engine === 'rtc' ? 'quic' : 'rtc'].get(peer);
    if (other?.open) this.detail(other);
    else if (engine === 'rtc' || !this.rtc) this.hooks.onLinkState(peer, 'closed');
    diagnostic('native.close', { peer, engine, reason });
  }

  destroy(peer: string): void {
    for (const link of [this.links.rtc.get(peer), this.links.quic.get(peer)]) {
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
