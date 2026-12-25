import { HEARTBEAT, type ServerMsg } from '@sendshuttle/shared';
import { diagnostic } from './diagnostics';

type RoomEvents = {
  join: (retry: number) => void;
  message: (socket: WebSocket, data: ServerMsg | ArrayBuffer) => void;
  interrupted: (code: number) => void;
  countdown: (seconds: number) => void;
};

/** 只负责房间信令的生命周期。独立的直连和已接收的文件可以跨信令重连保留。 */
export class RoomConnection {
  socket: WebSocket | null = null;
  private ready = false;
  private stopped = false;
  private locked = false;
  private retry = 0;
  private tick?: number;
  private deadline?: number;
  private heartbeat?: number;

  constructor(private readonly url: string, private readonly events: RoomEvents) {}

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
    if (this.stopped || this.socket) return false;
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
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.heartbeat);
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    socket?.close(1000, 'bye');
  }

  private open() {
    window.clearInterval(this.tick);
    this.events.countdown(0);
    const socket = this.socket = new WebSocket(this.url);
    socket.binaryType = 'arraybuffer';
    this.expectResponse();
    socket.onopen = () => {
      if (socket === this.socket) this.events.join(this.retry);
    };
    socket.onmessage = event => {
      if (socket !== this.socket) return;
      if (event.data instanceof ArrayBuffer) return this.events.message(socket, event.data);
      let message: ServerMsg;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message?.t === 'welcome') {
        this.ready = true;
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
      diagnostic('socket.close', { code: event.code, clean: event.wasClean });
      this.interrupt(event.code);
    };
  }

  private schedulePing() {
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.heartbeat);
    this.heartbeat = window.setTimeout(() => this.ping(), HEARTBEAT);
  }

  private ping() {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    window.clearTimeout(this.heartbeat);
    this.socket.send(JSON.stringify({ t: 'ping', ts: Date.now() }));
    this.expectResponse();
  }

  private expectResponse() {
    window.clearTimeout(this.deadline);
    this.deadline = window.setTimeout(() => {
      diagnostic('socket.timeout', { stage: this.ready ? 'heartbeat' : 'join' });
      this.interrupt(4000);
    }, 12_000);
  }

  private interrupt(code: number) {
    this.closeSocket();
    this.locked = code === 4003;
    this.events.interrupted(code);
    if (this.stopped || this.locked) return;
    this.retry = Math.min(this.retry + 1, 8);
    const delay = Math.min(1000 * Math.pow(1.7, this.retry - 1), 15_000);
    diagnostic('socket.reconnect', { retry: this.retry, delayMs: delay });
    const until = Date.now() + delay;
    this.events.countdown(Math.ceil(delay / 1000));
    this.tick = window.setInterval(() => {
      const remaining = until - Date.now();
      if (remaining <= 0) this.reconnect();
      else this.events.countdown(Math.ceil(remaining / 1000));
    }, 250);
  }
}
