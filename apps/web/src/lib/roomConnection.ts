import { HEARTBEAT, type ServerMsg } from '@sendshuttle/shared';
import { diagnostic } from './diagnostics';

type Stage = 'connect' | 'join' | 'online' | 'heartbeat';

type RoomEvents = {
  join: (retry: number) => void;
  message: (socket: WebSocket, data: ServerMsg | ArrayBuffer) => void;
  interrupted: (code: number, stage: Stage) => void;
  countdown: (seconds: number) => void;
};

/** 只负责房间信令的生命周期。独立的直连和已接收的文件可以跨信令重连保留。 */
export class RoomConnection {
  socket: WebSocket | null = null;
  private stage: Stage = 'connect';
  private stopped = false;
  private locked = false;
  private retry = 0;
  private tick?: number;
  private deadline?: number;
  private heartbeat?: number;
  private opening = false;
  private generation = 0;
  private route: 'webview' | 'native' = 'webview';
  private started = 0;

  constructor(private readonly url: string, private readonly events: RoomEvents) {}

  private get ready() {
    return this.stage === 'online' || this.stage === 'heartbeat';
  }

  start() {
    window.addEventListener('online', this.wake);
    window.addEventListener('pageshow', this.wake);
    document.addEventListener('visibilitychange', this.wake);
    this.open();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener('online', this.wake);
    window.removeEventListener('pageshow', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    window.clearInterval(this.tick);
    this.closeSocket();
  }

  reconnect() {
    if (this.stopped || this.socket || this.opening) return false;
    this.locked = false;
    this.open();
    return true;
  }

  private wake = (event: Event) => {
    if (this.stopped || this.locked || (event.type === 'visibilitychange' && document.hidden)) return;
    if (!this.socket) this.reconnect();
    else if (this.ready) this.ping();
  };

  private closeSocket() {
    this.generation++;
    this.opening = false;
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.heartbeat);
    const socket = this.socket;
    this.socket = null;
    this.stage = 'connect';
    socket?.close(1000, 'bye');
  }

  private open() {
    window.clearInterval(this.tick);
    this.events.countdown(0);
    this.started = Date.now();
    this.opening = true;
    const generation = ++this.generation;
    this.expectResponse('connect');
    const native = window.lumenDesktop?.openRoomSocket;
    if (this.route === 'native' && native) {
      const url = new URL(this.url);
      void native('https://' + url.host, url.searchParams.get('room') || '').then(endpoint => {
        if (generation === this.generation) this.attach(endpoint);
      }, () => {
        if (generation !== this.generation) return;
        diagnostic('socket.native-unavailable');
        this.route = 'webview';
        this.attach(this.url);
      });
      return;
    }
    this.attach(this.url);
  }

  private attach(endpoint: string) {
    this.opening = false;
    diagnostic('socket.dial', { route: this.route, retry: this.retry });
    let socket: WebSocket;
    try {
      socket = this.socket = new WebSocket(endpoint);
    } catch {
      this.interrupt(1006);
      return;
    }
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      if (socket !== this.socket) return;
      diagnostic('socket.connected', { route: this.route, durationMs: Date.now() - this.started });
      this.expectResponse('join');
      this.events.join(this.retry);
    };
    socket.onmessage = event => {
      if (socket !== this.socket) return;
      if (event.data instanceof ArrayBuffer) return this.events.message(socket, event.data);
      let message: ServerMsg;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message?.t === 'welcome') {
        this.retry = 0;
        this.schedulePing();
      } else if (message?.t === 'pong' && this.ready) {
        this.schedulePing();
      }
      if (message?.t) this.events.message(socket, message);
    };
    socket.onerror = () => {
      if (socket === this.socket) diagnostic('socket.error');
    };
    socket.onclose = event => {
      if (socket !== this.socket) return;
      diagnostic('socket.close', { code: event.code, clean: event.wasClean, route: this.route, stage: this.stage });
      this.interrupt(event.code);
    };
  }

  private schedulePing() {
    this.stage = 'online';
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.heartbeat);
    this.heartbeat = window.setTimeout(() => this.ping(), HEARTBEAT);
  }

  private ping() {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      if (this.ready) this.interrupt(1006);
      return;
    }
    window.clearTimeout(this.heartbeat);
    this.socket.send(JSON.stringify({ t: 'ping', ts: Date.now() }));
    this.expectResponse('heartbeat');
  }

  private expectResponse(stage: Stage) {
    this.stage = stage;
    window.clearTimeout(this.deadline);
    this.deadline = window.setTimeout(() => {
      diagnostic('socket.timeout', { stage, route: this.route, retry: this.retry });
      this.interrupt(4000);
    }, 12_000);
  }

  private interrupt(code: number) {
    const stage = this.stage;
    this.closeSocket();
    this.locked = code === 4003;
    this.events.interrupted(code, stage);
    if (this.stopped || this.locked) return;
    // 重试仍在同一个云端房间。两条路径串行切换，避免同一设备重复入房。
    if (window.lumenDesktop?.openRoomSocket && this.url.startsWith('wss://')) {
      this.route = this.route === 'webview' ? 'native' : 'webview';
    }
    this.retry = Math.min(this.retry + 1, 8);
    const delay = Math.round(Math.min(1000 * Math.pow(1.7, this.retry - 1), 15_000));
    diagnostic('socket.reconnect', { retry: this.retry, delayMs: delay, route: this.route });
    const until = Date.now() + delay;
    this.events.countdown(Math.ceil(delay / 1000));
    this.tick = window.setInterval(() => {
      const remaining = until - Date.now();
      if (remaining <= 0) this.reconnect();
      else this.events.countdown(Math.ceil(remaining / 1000));
    }, 250);
  }
}
