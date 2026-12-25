import { randomId } from '@sendshuttle/shared';
import type { SignalData } from './rtc';

type Fields = Record<string, string | number | boolean | undefined>;

// 网页端仅保留本标签页最近的诊断事件，不写入持久存储或上传到房间。
const recentEvents: string[] = [];
const MAX_EVENTS = 1200;

export function diagnostic(event: string, fields: Fields = {}): void {
  if (window.lumenDesktop?.recordDiagnostic) {
    window.lumenDesktop.recordDiagnostic(event, fields);
    return;
  }
  const visibility = typeof document === 'undefined' ? undefined : document.visibilityState;
  recentEvents.push(JSON.stringify({ ts: Date.now(), event, visibility, fields }));
  if (recentEvents.length > MAX_EVENTS) recentEvents.splice(0, 100);
}

export function downloadBrowserDiagnostics(): void {
  const url = URL.createObjectURL(new Blob([recentEvents.join('\n'), '\n'], { type: 'text/plain;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `SendShuttle-web-${Date.now()}.log`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Record a category, never the raw OS, SDP, or peer-supplied error message.
export function failureKind(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOSPC|磁盘空间/.test(message)) return 'disk-full';
  if (/校验|integrity/.test(message)) return 'integrity';
  if (/源文件已变化|source-changed/.test(message)) return 'source-changed';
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

export function addressScope(address?: string | null): string {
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
  const [first, second, third] = address.split('.').map(Number);
  if (first === 100 && second >= 64 && second <= 127) return 'shared-v4';
  if (first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31)) return 'private-v4';
  if (first === 0) return 'hidden';
  if (first >= 224 || (first === 198 && (second === 18 || second === 19)) ||
      (first === 192 && second === 0 && (third === 0 || third === 2)) ||
      (first === 198 && second === 51 && third === 100) ||
      (first === 203 && second === 0 && third === 113)) return 'reserved-v4';
  return 'public-v4';
}

function candidateFields(candidate: RTCIceCandidate): Fields {
  return {
    candidateType: candidate.type ?? 'unknown', protocol: candidate.protocol ?? 'unknown',
    scope: addressScope(candidate.address), port: candidate.port ?? undefined,
    relatedScope: addressScope(candidate.relatedAddress), relatedPort: candidate.relatedPort ?? undefined,
    tcpType: candidate.tcpType ?? undefined,
    predicted: candidate.foundation === 'LumenNext' || undefined,
  };
}

function iceServer(url?: string) {
  if (!url) return undefined;
  if (/^turns?:/i.test(url)) return 'turn';
  if (/^stuns?:stun\.cloudflare\.com:/i.test(url)) return 'cloudflare';
  const google = /^stuns?:stun(\d*)\.l\.google\.com:/i.exec(url);
  return google ? 'google' + google[1] : 'other';
}

/** Both ends can match the offer's de-identified SDP session ID. */
export function observeRtc(pc: RTCPeerConnection, self: string, peer: string, isOfferer = self < peer) {
  const link = 'l' + randomId(12);
  const started = performance.now();
  const reportedMappings = new Set<string>();
  let offerId: string | undefined;
  let outgoingIce = 0, incomingIce = 0, unsent = 0;
  let lastChecks: Fields | undefined;
  const log = (event: string, fields: Fields = {}) => diagnostic(event, {
    link, peer, offerId, elapsedMs: Math.round(performance.now() - started), ...fields,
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
      const count = (key: 'requestsSent' | 'requestsReceived' | 'responsesReceived' | 'responsesSent') =>
        pairs.length && pairs.every(p => typeof p[key] === 'number')
          ? pairs.reduce((sum, p) => sum + p[key]!, 0) : undefined;
      const checks = {
        pairCount: pairs.length, selected: Boolean(selectedId),
        requestsSent: count('requestsSent'), requestsReceived: count('requestsReceived'),
        responsesReceived: count('responsesReceived'), responsesSent: count('responsesSent'),
      };
      // WebView 进入 failed 时通常已清空候选对，保留最后一次非空采样。
      if (pairs.length) lastChecks = { ...checks, sampledAtMs: Math.round(performance.now() - started) };
      log('rtc.stats', {
        trigger, ...state, ...checks, outgoingIce, incomingIce, unsent,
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
          remotePredicted: remote?.foundation === 'LumenNext' || undefined,
          relayProtocol: local?.relayProtocol, bytesSent: pair.bytesSent, bytesReceived: pair.bytesReceived,
          requestsSent: pair.requestsSent, responsesReceived: pair.responsesReceived,
          requestsReceived: pair.requestsReceived, responsesSent: pair.responsesSent,
          rttMs: pair.currentRoundTripTime === undefined ? undefined : Math.round(pair.currentRoundTripTime * 1000),
        });
      }
    } catch (error) {
      log('rtc.stats-error', { trigger, error: failureKind(error) });
    }
  }

  log('rtc.created', { self, role: isOfferer ? 'offerer' : 'answerer', policy: pc.getConfiguration().iceTransportPolicy });
  // Chromium can remove failed pairs by the time it fires the terminal state.
  const timers = [2000, 5000, 10000, 14000].map(delay => window.setTimeout(() => {
    if (pc.connectionState !== 'connected' && pc.connectionState !== 'closed') void snapshot('checking');
  }, delay));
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
    else log('rtc.gathered', { outgoingIce, incomingIce, ...states() });
  });
  pc.addEventListener('icecandidateerror', event => {
    log('rtc.candidate-error', {
      server: iceServer(event.url),
      scope: addressScope(event.address), port: event.port ?? undefined, code: event.errorCode, reason: failureKind(event.errorText),
    });
  });

  function signal(direction: 'in' | 'out', data: SignalData, sent?: boolean) {
    const fields: Fields = { direction, kind: data.kind, sent };
    if ('sdp' in data) {
      const descriptionId = /^o=\S+ (\d{1,20}) /m.exec(data.sdp)?.[1];
      if (data.kind === 'offer') offerId = descriptionId;
      fields.descriptionId = descriptionId;
    }
    if (sent === false) unsent++;
    if (data.kind === 'ice') {
      fields.index = direction === 'in' ? ++incomingIce : ++outgoingIce;
      try { Object.assign(fields, candidateFields(new RTCIceCandidate(data.candidate))); }
      catch { fields.reason = 'invalid-candidate'; }
    }
    log('rtc.signal', fields);
  }

  function stop() {
    timers.forEach(timer => window.clearTimeout(timer));
    const stage = pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed' ? 'data-channel'
      : !pc.remoteDescription || !pc.localDescription ? 'signaling'
      : !incomingIce || !outgoingIce ? 'candidate-exchange'
      : lastChecks?.requestsSent && lastChecks.responsesReceived === 0 && lastChecks.requestsReceived === 0
        ? 'ice-no-reply' : 'ice-checks';
    log('rtc.summary', { ...states(), ...lastChecks, outgoingIce, incomingIce, unsent, stage });
  }
  return { id: link, log, signal, snapshot, stop };
}
