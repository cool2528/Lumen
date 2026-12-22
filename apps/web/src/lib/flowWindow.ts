export const FLOW_WINDOW = 1024 * 1024;
export const DIRECT_ACK = FLOW_WINDOW / 4;
export const TURN_ACK = 32 * 1024;
export const TURN_WINDOW = 256 * 1024;

// 与 Rust 收发器使用同一协商方式。按接收端实际写入速度调整在途字节数。
export class FlowWindow {
  limit = FLOW_WINDOW;
  private sampled = 0;
  private since = 0;
  private adaptive = false;

  ready(mode: string, ackEvery: number, offset: number, now: number) {
    this.adaptive = mode === 'p2p' && ackEvery === DIRECT_ACK;
    this.limit = mode === 'turn' && ackEvery === TURN_ACK ? TURN_WINDOW : FLOW_WINDOW;
    this.sampled = offset;
    this.since = now;
  }

  acknowledge(received: number, now: number) {
    if (!this.adaptive || received - this.sampled < this.limit) return;
    const elapsed = now - this.since;
    if (elapsed < 250) this.limit = Math.min(this.limit + DIRECT_ACK, 4 * FLOW_WINDOW);
    else if (elapsed > 1000) this.limit = Math.max(2, Math.floor(this.limit / (2 * DIRECT_ACK))) * DIRECT_ACK;
    this.sampled = received;
    this.since = now;
  }
}
