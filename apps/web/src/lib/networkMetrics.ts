import { diagnostic } from './diagnostics';
import type { Route } from './delivery';
import { isEncryptedRelay } from './mesh';

// 本次房间内，以一次发送尝试中的一个收件人为单位。建链等待包括协议选择，
// 复用已建立的连接时可以接近 0。仅在收到完成确认后计入送达比例。
export class NetworkMetrics {
  private attempts = 0;
  private opened = 0;
  private waitMs = 0;
  private direct = 0;
  private relayed = 0;
  private tailnet = 0;
  private failures = new Map<string, number>();

  connection(outcome: string, elapsedMs: number) {
    this.attempts++;
    if (outcome === 'open') {
      this.opened++;
      this.waitMs += elapsedMs;
    } else {
      this.failures.set(outcome, (this.failures.get(outcome) || 0) + 1);
    }
    diagnostic('network.direct', { outcome, elapsedMs, ...this.totals() });
  }

  complete(route: Route) {
    if (route === 'tailscale') this.tailnet++;
    else if (route === 'turn' || route === 'native-turn' || route === 'live' || isEncryptedRelay(route)) this.relayed++;
    else this.direct++;
    diagnostic('network.delivered', { route, ...this.totals() });
  }

  private totals() {
    const delivered = this.direct + this.relayed;
    return {
      attempts: this.attempts, opened: this.opened, direct: this.direct, relayed: this.relayed,
      tailnet: this.tailnet,
      successPercent: this.attempts ? Math.round(100 * this.opened / this.attempts) : undefined,
      meanWaitMs: this.opened ? Math.round(this.waitMs / this.opened) : undefined,
      relayPercent: delivered ? Math.round(100 * this.relayed / delivered) : undefined,
    };
  }

  snapshot() {
    return { ...this.totals(), failures: Object.fromEntries(this.failures) };
  }
}
