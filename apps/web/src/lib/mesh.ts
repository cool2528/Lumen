/** Directed room capabilities. A route is usable only when both endpoints support it. */
export type MeshEngine = 'easytier' | 'tailscale' | 'akkio';
export type MeshMode = 'auto' | 'off' | MeshEngine;
export type MeshSupport = { tailscale: boolean; prefer?: MeshEngine };
export type MeshPlan = { first?: MeshEngine; backups: MeshEngine[] };

export function isMesh(engine?: string): engine is MeshEngine {
  return engine === 'easytier' || engine === 'tailscale' || engine === 'akkio';
}

export function meshSupport(config: LumenDesktopConnection | undefined | null, cloud: boolean): MeshSupport | undefined {
  if (!config?.meshAvailable || config.nativeMesh === 'off' || !(config.nativeRtc || config.nativeQuic)) return;
  const tailscale = cloud && !!config.tailscaleAuthorized;
  const prefer = config.nativeMesh === 'easytier' || (cloud && config.nativeMesh === 'akkio')
    || (tailscale && config.nativeMesh === 'tailscale')
    ? config.nativeMesh : undefined;
  return { tailscale, prefer };
}

// A timezone is a weak, local ordering hint. Never send a location, use an IP
// lookup, or require both endpoints to infer the same region. The initiator
// names one engine in its offer. Explicit preferences win over the hint.
export function meshPlan(self: string, peer: string, local?: MeshSupport, remote?: MeshSupport,
  zone = Intl.DateTimeFormat().resolvedOptions().timeZone): MeshPlan {
  if (!local || !remote) return { backups: [] };
  const both = local.tailscale && remote.tailscale;
  const mainland = ['Asia/Shanghai', 'Asia/Chongqing', 'Asia/Urumqi', 'Asia/Harbin'].includes(zone);
  const routes: MeshEngine[] = both
    ? (mainland ? ['easytier', 'tailscale'] : ['tailscale', 'easytier']) : ['easytier'];
  // A preference from just one endpoint never authorizes a public relay.
  if (local.prefer === 'akkio' && remote.prefer === 'akkio') return { first: 'akkio', backups: routes };
  const prefs = self < peer ? [local.prefer, remote.prefer] : [remote.prefer, local.prefer];
  const first = prefs.find((route): route is MeshEngine => !!route && routes.includes(route));
  return { first, backups: routes.filter(route => route !== first) };
}
