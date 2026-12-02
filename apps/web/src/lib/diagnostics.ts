import { randomId } from '@lumen/shared';
import type { SignalData } from './rtc';

type Fields = Record<string, string | number | boolean | undefined>;

export function diagnostic(event: string, fields: Fields = {}): void {
  window.lumenDesktop?.recordDiagnostic?.(event, fields);
}

// Record a category, never the raw OS, SDP, or peer-supplied error message.
export function failureKind(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOSPC|磁盘空间/.test(message)) return 'disk-full';
  if (/EACCES|EPERM|写入权限/.test(message)) return 'permission-denied';
  if (/超时|timed? ?out/i.test(message)) return 'timeout';
  if (/lookup|resolve|DNS/i.test(message)) return 'dns';
  if (/unreachable|unavailable|不可用/i.test(message)) return 'unreachable';
  if (/ufrag|username fragment/i.test(message)) return 'ice-generation-mismatch';
  if (/wrong state|invalid signaling state/i.test(message)) return 'invalid-signaling-state';
  if (/断开|中断|离开|closed/i.test(message)) return 'disconnected';
  if (/不完整|文件大小/.test(message)) return 'size-mismatch';
  if (/版本|过旧/.test(message)) return 'incompatible-client';
  if (/未准备好/.test(message)) return 'receiver-not-ready';
  if (typeof RTCError !== 'undefined' && error instanceof RTCError) return error.errorDetail;
  return error instanceof Error ? error.name : 'unknown';
}

function addressScope(address?: string | null): string {
  if (!address) return 'hidden';
  // Chromium exposes IPv6 in brackets on RTCIceCandidate, and without them in RTCStats.
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  if (/\.local\.?$/i.test(address)) return 'mdns';
  if (address.includes(':')) {
    if (address === '::1') return 'loopback-v6';
    if (/^fe[89ab]/i.test(address)) return 'link-local-v6';
    if (/^f[cd]/i.test(address)) return 'private-v6';
    return /^[23]/.test(address) ? 'global-v6' : 'other-v6';
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) return 'hostname';
  if (/^127\./.test(address)) return 'loopback-v4';
  if (/^169\.254\./.test(address)) return 'link-local-v4';
  const [first, second] = address.split('.').map(Number);
  if (first === 100 && second >= 64 && second <= 127) return 'shared-v4';
  if (first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31)) return 'private-v4';
  return address === '0.0.0.0' ? 'hidden' : 'public-v4';
}

function candidateFields(candidate: RTCIceCandidate): Fields {
  return {
    candidateType: candidate.type ?? 'unknown', protocol: candidate.protocol ?? 'unknown',
    scope: addressScope(candidate.address), port: candidate.port ?? undefined,
    relatedScope: addressScope(candidate.relatedAddress), relatedPort: candidate.relatedPort ?? undefined,
    tcpType: candidate.tcpType ?? undefined,
  };
}

function iceServer(url?: string) {
  if (!url) return undefined;
  if (/^stuns?:stun\.cloudflare\.com:/i.test(url)) return 'cloudflare';
  const google = /^stuns?:stun(\d*)\.l\.google\.com:/i.exec(url);
  return google ? 'google' + google[1] : 'other';
}

/** Passive observers for a desktop connection. Both ends can match the offer's de-identified SDP session ID. */
export function observeRtc(pc: RTCPeerConnection, self: string, peer: string) {
  if (!window.lumenDesktop?.recordDiagnostic) return;
  const link = 'l' + randomId(12);
  const started = performance.now();
  const reportedMappings = new Set<string>();
  const log = (event: string, fields: Fields = {}) => diagnostic(event, {
    link, peer, elapsedMs: Math.round(performance.now() - started), ...fields,
  });
  const states = (): Fields => ({
    signaling: pc.signalingState, ice: pc.iceConnectionState, gathering: pc.iceGatheringState,
    connection: pc.connectionState, localDescription: pc.localDescription?.type, remoteDescription: pc.remoteDescription?.type,
  });

  async function snapshot(trigger: string) {
    const state = states();
    try {
      const report = await pc.getStats();
      const entries = [...report.values()];
      for (const item of entries) {
        if (item.type !== 'local-candidate' || !['srflx', 'relay'].includes(item.candidateType) || reportedMappings.has(item.id)) continue;
        reportedMappings.add(item.id);
        log('rtc.mapping', { server: iceServer(item.url), candidateType: item.candidateType, protocol: item.protocol,
          scope: addressScope(item.address), port: item.port, relatedScope: addressScope(item.relatedAddress), relatedPort: item.relatedPort });
      }
      const selectedId = entries.find(row => row.type === 'transport' && row.selectedCandidatePairId)?.selectedCandidatePairId;
      const pairs: RTCIceCandidatePairStats[] = entries.filter(row => row.type === 'candidate-pair');
      log('rtc.stats', {
        trigger, ...state, pairCount: pairs.length, selected: Boolean(selectedId),
        localCount: entries.filter(row => row.type === 'local-candidate').length,
        remoteCount: entries.filter(row => row.type === 'remote-candidate').length,
      });
      pairs.sort((a, b) => Number(b.id === selectedId) - Number(a.id === selectedId)
        || (b.responsesReceived ?? 0) - (a.responsesReceived ?? 0));
      for (const pair of pairs.slice(0, 12)) {
        const local = report.get(pair.localCandidateId);
        const remote = report.get(pair.remoteCandidateId);
        log('rtc.pair', {
          trigger, pair: pair.id, selected: pair.id === selectedId, nominated: pair.nominated, state: pair.state,
          localType: local?.candidateType, localProtocol: local?.protocol, localScope: addressScope(local?.address), localPort: local?.port,
          remoteType: remote?.candidateType, remoteProtocol: remote?.protocol, remoteScope: addressScope(remote?.address), remotePort: remote?.port,
          requestsSent: pair.requestsSent, responsesReceived: pair.responsesReceived,
          requestsReceived: pair.requestsReceived, responsesSent: pair.responsesSent,
          rttMs: pair.currentRoundTripTime === undefined ? undefined : Math.round(pair.currentRoundTripTime * 1000),
        });
      }
    } catch (error) {
      log('rtc.stats-error', { trigger, error: failureKind(error) });
    }
  }

  log('rtc.created', { self, role: self < peer ? 'offerer' : 'answerer', policy: pc.getConfiguration().iceTransportPolicy });
  // Chromium can remove failed pairs by the time it fires the terminal state.
  const timer = window.setTimeout(() => {
    if (pc.connectionState !== 'connected' && pc.connectionState !== 'closed') void snapshot('checking');
  }, 4000);
  for (const name of ['signalingstatechange', 'icegatheringstatechange', 'iceconnectionstatechange', 'connectionstatechange'] as const) {
    pc.addEventListener(name, () => {
      log('rtc.state', { trigger: name, ...states() });
      if (name === 'connectionstatechange' && ['connected', 'disconnected', 'failed'].includes(pc.connectionState)) {
        void snapshot(pc.connectionState);
      }
    });
  }
  pc.addEventListener('icecandidate', ({ candidate }) => {
    if (candidate) log('rtc.candidate', candidateFields(candidate));
  });
  pc.addEventListener('icecandidateerror', event => {
    log('rtc.candidate-error', {
      server: iceServer(event.url),
      scope: addressScope(event.address), port: event.port ?? undefined, code: event.errorCode, reason: failureKind(event.errorText),
    });
  });

  function signal(direction: 'in' | 'out', data: SignalData, sent?: boolean) {
    const fields: Fields = { direction, kind: data.kind, sent };
    if ('sdp' in data) fields.descriptionId = /^o=\S+ (\d+) /m.exec(data.sdp)?.[1];
    if (data.kind === 'ice' && direction === 'in') {
      try { Object.assign(fields, candidateFields(new RTCIceCandidate(data.candidate))); }
      catch { fields.reason = 'invalid-candidate'; }
    }
    log('rtc.signal', fields);
  }

  return { log, signal, snapshot, stop: () => window.clearTimeout(timer) };
}
