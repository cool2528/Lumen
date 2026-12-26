import type { Peer } from '@sendshuttle/shared';
import { isEncryptedRelay, isMesh, type MeshEngine } from './mesh';

export type Route = 'rtc' | 'quic' | MeshEngine | 'webview' | 'turn' | 'native-turn' | 'live';

// The file card carries the requested mode for protocol compatibility.
// Diagnostics describe the path that actually carries each recipient's bytes.
export function routeKind(engine: Route | 'relay') {
  if (engine === 'turn' || engine === 'native-turn') return 'turn';
  if (engine === 'tailscale') return 'tailnet';
  if (engine === 'live' || engine === 'relay' || isEncryptedRelay(engine)) return 'relay';
  return 'direct';
}

export function describeRoutes(engines: (Route | 'relay')[]) {
  const kinds = new Set(engines.map(routeKind));
  return { engine: [...new Set(engines)].join(','), route: kinds.size === 1 ? routeKind(engines[0]) : 'mixed' };
}

const phaseLabels = {
  queued: '正在排队',
  preparing: '正在检查文件',
  waiting: '等待对方接收',
  resuming: '正在核对已接收的部分',
  verifying: '正在校验文件',
  confirming: '等待对方确认收完',
};

export type TransferPhase = { stage: keyof typeof phaseLabels; bytes: number; total: number };

export function phaseInfo({ stage, bytes, total }: TransferPhase) {
  const fraction = (stage === 'preparing' || stage === 'resuming' || stage === 'verifying') && total
    ? Math.min(bytes / total, 1) : undefined;
  const label = phaseLabels[stage];
  return { label, fraction, text: fraction == null ? label : `${label} ${Math.floor(fraction * 100)}%` };
}

export type Recipient = {
  id: string;
  name: string;
  route?: Route;
  progress: number;
  delivered: boolean;
  phase?: TransferPhase;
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
  private readonly phases = new Map<string, TransferPhase>();
  readonly skipped: { name: string; limit: number }[] = [];
  readonly routes = new Map<string, Route>();
  attempt = 0;
  announced = false;

  constructor(selected: Peer[] = [], size = 0) {
    for (const { id, name, receiveLimit } of selected) {
      if (receiveLimit != null && size > receiveLimit) this.skipped.push({ name, limit: receiveLimit });
      else this.recipients.push({ id, name });
    }
  }

  pending(online: Peer[]): Peer[] | null {
    if (!this.recipients.length && !this.skipped.length) this.recipients = online.map(({ id, name }) => ({ id, name }));
    this.failures.clear();
    this.phases.clear();
    const pending = this.recipients.map(p => p.id).filter(id => !this.delivered.has(id));
    const targets = online.filter(p => pending.includes(p.id));
    for (const id of pending) if (!targets.some(p => p.id === id)) this.fail(id, '已离线');
    return targets.length === pending.length ? targets : null;
  }

  fail(id: string, reason: string) {
    this.phases.delete(id);
    this.failures.set(id, reason);
  }

  setPhase(id: string, phase: TransferPhase) {
    if (!this.delivered.has(id) && !this.failures.has(id)) this.phases.set(id, phase);
  }

  // Only replace the overall network progress when everyone left is in the
  // same phase. A slow recipient's local work must not hide other transfers.
  get phase(): TransferPhase | undefined {
    const active = this.recipients.filter(p => !this.delivered.has(p.id) && !this.failures.has(p.id));
    if (!active.length) return;
    const first = this.phases.get(active[0].id);
    if (first && active.every(p => this.phases.get(p.id)?.stage === first.stage)) return first;
  }

  snapshot(): Recipient[] {
    return this.recipients.map(({ id, name }) => ({
      id, name, route: this.routes.get(id), delivered: this.delivered.has(id),
      progress: this.progress.get(id) ?? 0, error: this.failures.get(id), phase: this.phases.get(id),
    }));
  }

  get fraction() {
    return this.recipients.length
      ? [...this.progress.values()].reduce((a, b) => a + b, 0) / this.recipients.length : 0;
  }

  update(id: string, sent: number, total: number): { progress: number; complete: boolean } {
    // Both senders reserve sent === total for the remote completion message.
    this.phases.delete(id);
    if (sent === total) this.delivered.add(id);
    this.progress.set(id, total ? sent / total : 1);
    return { progress: this.fraction, complete: this.delivered.size === this.recipients.length };
  }

  get directOnly(): boolean {
    for (const [id, route] of this.routes) {
      if (!this.delivered.has(id) && (route === 'quic' || isMesh(route) || (route === 'rtc' && this.progress.has(id)))) return true;
    }
    return false;
  }
}
