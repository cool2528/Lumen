import type { Peer } from '@lumen/shared';

export type Route = 'rtc' | 'quic' | 'webview' | 'turn' | 'native-turn' | 'live';

export type Recipient = {
  id: string;
  name: string;
  route?: Route;
  progress: number;
  delivered: boolean;
  error?: string;
};

export type Rate = { sampledAt: number; sampledBytes: number; speedBps?: number };

// 累计短间隔的更新，直到采样跨度足够。暂停、续传和从头重发都从新基线开始。
export function sampleRate(previous: Rate | undefined, bytes: number, now: number): Rate {
  if (!previous || bytes < previous.sampledBytes) return { sampledAt: now, sampledBytes: bytes };
  const elapsed = now - previous.sampledAt;
  if (elapsed < 250) return previous;
  const speed = (bytes - previous.sampledBytes) * 1000 / elapsed;
  return { sampledAt: now, sampledBytes: bytes,
    speedBps: previous.speedBps == null ? speed : previous.speedBps * 0.65 + speed * 0.35 };
}

/** One file card, a fixed recipient set and independent per-peer commits. */
export class Delivery {
  private recipients: Pick<Peer, 'id' | 'name'>[] = [];
  private readonly delivered = new Set<string>();
  private readonly progress = new Map<string, number>();
  private readonly failures = new Map<string, string>();
  readonly routes = new Map<string, Route>();
  attempt = 0;
  announced = false;

  constructor(selected: Peer[] = []) {
    this.recipients = selected.map(({ id, name }) => ({ id, name }));
  }

  pending(online: Peer[]): Peer[] | null {
    if (!this.recipients.length) this.recipients = online.map(({ id, name }) => ({ id, name }));
    this.failures.clear();
    const pending = this.recipients.map(p => p.id).filter(id => !this.delivered.has(id));
    const targets = online.filter(p => pending.includes(p.id));
    for (const id of pending) if (!targets.some(p => p.id === id)) this.fail(id, '已离线');
    return targets.length === pending.length ? targets : null;
  }

  fail(id: string, reason: string) {
    this.failures.set(id, reason);
  }

  snapshot(): Recipient[] {
    return this.recipients.map(({ id, name }) => ({
      id, name, route: this.routes.get(id), delivered: this.delivered.has(id),
      progress: this.progress.get(id) ?? 0, error: this.failures.get(id),
    }));
  }

  get fraction() {
    return this.recipients.length
      ? [...this.progress.values()].reduce((a, b) => a + b, 0) / this.recipients.length : 0;
  }

  update(id: string, sent: number, total: number): { progress: number; complete: boolean } {
    // Both senders reserve sent === total for the remote completion message.
    if (sent === total) this.delivered.add(id);
    this.progress.set(id, total ? sent / total : 1);
    return { progress: this.fraction, complete: this.delivered.size === this.recipients.length };
  }

  get directOnly(): boolean {
    for (const [id, route] of this.routes) {
      if (!this.delivered.has(id) && (route === 'quic' || (route === 'rtc' && this.progress.has(id)))) return true;
    }
    return false;
  }
}
