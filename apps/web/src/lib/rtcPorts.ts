import { randomId } from '@lumen/shared';
import { diagnostic, failureKind } from './diagnostics';
import { DESKTOP_CONNECTION } from './env';

// An explicit same-port router rule can differ from the mapping STUN observed on its own connection.
function forwardedCandidate(ice: RTCIceCandidate, range: LumenDesktopConnection['webrtcUdpRange']): RTCIceCandidateInit | null {
  const port = ice.relatedPort;
  if (!range?.min || ice.type !== 'srflx' || ice.protocol !== 'udp' || !port || port === ice.port ||
      port < range.min || port > range.max || !ice.address || !/^\d+\.\d+\.\d+\.\d+$/.test(ice.address)) return null;
  const result = ice.toJSON();
  const fields = ice.candidate.split(/\s+/);
  fields[0] = 'candidate:F' + fields[0].slice('candidate:'.length, 'candidate:'.length + 31);
  fields[5] = String(port);
  result.candidate = fields.join(' ');
  return result;
}

function routerCandidate(base: RTCIceCandidate, mapping: LumenRtcPortMapping): RTCIceCandidateInit {
  const fields = base.candidate.split(/\s+/);
  fields[0] = 'candidate:M' + fields[0].slice('candidate:'.length, 'candidate:'.length + 31);
  fields[3] = String(100 * 0x1000000 + ((base.priority || 0) & 0xffffff));
  fields[4] = mapping.address;
  fields[5] = String(mapping.port);
  fields[7] = 'srflx';
  fields.splice(8, 0, 'raddr', '0.0.0.0', 'rport', '0');
  return { ...base.toJSON(), candidate: fields.join(' ') };
}

/**
 * One lease owner per direct WebRTC connection. Both engines report their
 * actual local candidates. TURN and QUIC own separate sockets.
 */
export function rtcPorts(
  announce: (candidate: RTCIceCandidateInit) => void,
  connecting: () => boolean,
  log: typeof diagnostic,
  owner = randomId(20),
) {
  const config = DESKTOP_CONNECTION;
  if (config?.mode !== 'cloud') return;
  const request = window.lumenDesktop?.mapRtcUdp;
  const automatic = !!(request && config.autoMapPorts && !config.forwardedPorts);
  if (!automatic && !config.forwardedPorts) return;

  const delay = automatic && new Promise<void>(resolve => window.setTimeout(resolve, 800));
  const requested = new Set<number>();
  const forwarded = new Set<string>();
  let announced = false;
  const release = () => {
    if (automatic) window.lumenDesktop?.releaseRtcUdp?.(owner);
  };

  function observe(candidate: RTCIceCandidate) {
    if (config?.forwardedPorts) {
      const mapped = forwardedCandidate(candidate, config.webrtcUdpRange);
      const key = [candidate.sdpMid, candidate.address, candidate.relatedPort].join('/');
      if (mapped && !forwarded.has(key)) {
        forwarded.add(key);
        announce(mapped);
        log('rtc.forwarded-candidate', { protocol: 'udp', port: candidate.relatedPort ?? undefined });
      }
      return;
    }
    const port = candidate.port;
    if (!delay || !request || candidate.type !== 'host' || candidate.protocol !== 'udp' ||
        !port || requested.has(port) || !candidate.address) return;
    const address = /^\d+(?:\.\d+){3}$/.test(candidate.address) ? candidate.address : undefined;
    if (!address && !/\.local\.?$/i.test(candidate.address)) return;
    requested.add(port);
    void delay.then(async () => {
      if (!connecting()) return;
      const mapping = await request({ owner, port, address });
      if (!mapping) return;
      if (!connecting()) {
        if (!announced) release();
        return;
      }
      announced = true;
      announce(routerCandidate(candidate, mapping));
      log('rtc.router-candidate', { protocol: 'udp', server: mapping.method, port: mapping.port, relatedPort: port });
    }).catch(error => log('rtc.router-error', { error: failureKind(error) }));
  }

  return { automatic, observe, release, get announced() { return announced; } };
}
