// 只使用本次 ICE 收集到的本机映射。对端提供的地址、端口不参与推算。
export function adjacentMapping(local: RTCIceCandidate[], report: RTCStatsReport) {
  const rows = [...report.values()];
  const pairs: RTCIceCandidatePairStats[] = rows.filter(row => row.type === 'candidate-pair');
  if (pairs.some(p => p.state === 'succeeded' || p.nominated || p.requestsReceived !== 0 || p.responsesReceived !== 0)) {
    return { reason: 'peer-traffic-or-unknown' };
  }
  const checking = pairs.filter(p => {
    const remote = report.get(p.remoteCandidateId);
    return p.state === 'in-progress' && (p.requestsSent ?? 0) > 0 &&
      remote?.candidateType === 'srflx' && remote.protocol === 'udp' && remote.address?.includes('.');
  });
  if (!checking.length) return { reason: 'no-ipv4-checks' };
  if (new Set(checking.map(p => p.localCandidateId)).size !== 1) return { reason: 'multiple-interfaces' };

  const byPort = new Map(local.map(c => [c.port, c]));
  if (byPort.size !== 2) return { reason: 'mapping-count' };
  const [a, b] = [...byPort.values()].sort((x, y) => (x.port ?? 0) - (y.port ?? 0));
  if (a.address !== b.address || a.sdpMid !== b.sdpMid || a.usernameFragment !== b.usernameFragment ||
      a.relatedPort !== b.relatedPort || a.relatedAddress !== b.relatedAddress) return { reason: 'different-sources' };
  if (!a.port || !b.port || a.port < 1024 || b.port >= 65535 || b.port !== a.port + 1) return { reason: 'non-sequential' };
  const servers = [a, b].map(c => rows.find(r => r.type === 'local-candidate' && r.candidateType === 'srflx' &&
    r.protocol === 'udp' && r.address === c.address && r.port === c.port)?.url);
  if (!servers[0] || !servers[1] || servers[0] === servers[1]) return { reason: 'stun-samples-unconfirmed' };

  // 只补一个低优先级候选，仍由 WebRTC 验证连通性和身份。
  const parts = b.candidate.split(/\s+/);
  if (parts[4] !== b.address || parts[7] !== 'srflx') return { reason: 'invalid-candidate' };
  parts[0] = 'candidate:LumenNext';
  parts[3] = String(90 * 0x1000000 + ((b.priority || 0) & 0xffffff));
  parts[5] = String(b.port + 1);
  return { candidate: { ...b.toJSON(), candidate: parts.join(' ') }, port: b.port + 1, low: a.port, high: b.port };
}
