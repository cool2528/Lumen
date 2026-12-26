/** Directed room capabilities. A route is usable only when both endpoints support it. */
type Preference = 'easytier' | 'tailscale' | 'akkio';
export type MeshEngine = Preference | 'room';
export type MeshMode = 'auto' | 'off' | Preference;
export type MeshSupport = { tailscale: boolean; prefer?: Preference; room?: boolean; assist?: boolean };
export type MeshPlan = { first?: MeshEngine; backups: MeshEngine[] };

export function isPreference(engine?: string): engine is Preference {
  return engine === 'easytier' || engine === 'tailscale' || engine === 'akkio';
}

export function isMesh(engine?: string): engine is MeshEngine {
  return isPreference(engine) || engine === 'room';
}

export function isEncryptedRelay(engine?: string): engine is 'akkio' | 'room' {
  return engine === 'akkio' || engine === 'room';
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
  if (local.room && remote.room) routes.push('room');
  // A preference from just one endpoint never authorizes a public relay.
  if (local.prefer === 'akkio' && remote.prefer === 'akkio') return { first: 'akkio', backups: routes };
  const prefs = self < peer ? [local.prefer, remote.prefer] : [remote.prefer, local.prefer];
  const first = prefs.find((route): route is Preference => !!route && routes.includes(route));
  return { first, backups: routes.filter(route => route !== first) };
}
