import { randomId } from '@sendshuttle/shared';
import { diagnostic, failureKind } from './diagnostics';
import { DESKTOP_CONNECTION, ROOM_MODE } from './env';

// WebKitGTK 可能没有 RTCIceCandidate 构造器。只解析本机 SDK 产生的 UDP 候选。
type LocalCandidate = Pick<RTCIceCandidate, 'candidate' | 'sdpMid' | 'type' | 'protocol' |
  'port' | 'relatedPort' | 'address' | 'priority' | 'toJSON'>;

export function nativeCandidate(data: RTCIceCandidateInit, localPort?: number): LocalCandidate | undefined {
  const candidate = data.candidate?.replace(/^a=/, '');
  const fields = candidate?.split(/\s+/);
  if (!candidate || !fields || !fields[0].startsWith('candidate:') || fields[2]?.toLowerCase() !== 'udp'
      || fields[6] !== 'typ' || !['host', 'srflx', 'prflx', 'relay'].includes(fields[7])) return;
  const port = Number(fields[5]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  const related = fields.indexOf('rport');
  return {
    candidate, sdpMid: data.sdpMid ?? null, protocol: 'udp', type: fields[7] as RTCIceCandidateType,
    address: fields[4], priority: Number(fields[3]), port,
    relatedPort: (related > 0 && Number(fields[related + 1])) || (fields[7] === 'srflx' && localPort) || null,
    toJSON: () => ({ ...data, candidate }),
  };
}

// An explicit same-port router rule can differ from the mapping STUN observed on its own connection.
function forwardedCandidate(ice: LocalCandidate, range: LumenDesktopConnection['webrtcUdpRange']): RTCIceCandidateInit | null {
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

function routerCandidate(base: LocalCandidate, mapping: LumenRtcPortMapping): RTCIceCandidateInit {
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
  if (!config || ROOM_MODE !== 'cloud') return;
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

  function observe(candidate: LocalCandidate) {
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
