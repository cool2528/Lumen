import type { Peer } from '@lumen/shared';

export type Route = 'rtc' | 'quic' | 'webview' | 'turn' | 'native-turn' | 'live';

/** One file card, a fixed recipient set and independent per-peer commits. */
export class Delivery {
  private recipients?: string[];
  private readonly delivered = new Set<string>();
  private readonly progress = new Map<string, number>();
  readonly routes = new Map<string, Route>();
  attempt = 0;
  announced = false;

  pending(online: Peer[]): Peer[] | null {
    if (!this.recipients && online.length) this.recipients = online.map(p => p.id);
    const pending = (this.recipients || []).filter(id => !this.delivered.has(id));
    const targets = online.filter(p => pending.includes(p.id));
    return targets.length === pending.length ? targets : null;
  }

  update(id: string, sent: number, total: number): { progress: number; complete: boolean } {
    // Both senders reserve sent === total for the remote completion message.
    if (sent === total) this.delivered.add(id);
    this.progress.set(id, total ? sent / total : 1);
    const count = this.recipients!.length;
    return {
      progress: [...this.progress.values()].reduce((a, b) => a + b, 0) / count,
      complete: this.delivered.size === count,
    };
  }

  get directOnly(): boolean {
    for (const [id, route] of this.routes) {
      if (!this.delivered.has(id) && (route === 'quic' || (route === 'rtc' && this.progress.has(id)))) return true;
    }
    return false;
  }
}
