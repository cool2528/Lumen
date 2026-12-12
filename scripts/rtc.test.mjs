// node --import tsx --test scripts/rtc.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { adjacentMapping } from '../apps/web/src/lib/iceMapping.ts';
import { observeRtc } from '../apps/web/src/lib/diagnostics.ts';
import { turnServer } from '../apps/web/src/lib/turn.ts';

test('TURN 控制台地址自动尝试 UDP 和 TCP，保留指定传输协议', () => {
  const config = { username: 'test-user', password: 'test-value' };
  assert.deepEqual(turnServer({ ...config, address: 'free.expressturn.com:3478' }).urls,
    ['turn:free.expressturn.com:3478?transport=udp', 'turn:free.expressturn.com:3478?transport=tcp']);
  assert.deepEqual(turnServer({ ...config, address: 'turns:example.com' }).urls, ['turns:example.com:5349?transport=tcp']);
  assert.deepEqual(turnServer({ ...config, address: 'turn:[2001:db8::1]:443?transport=tcp' }).urls,
    ['turn:[2001:db8::1]:443?transport=tcp']);
  for (const address of ['https://example.com', 'turn:a@host', 'turn:host:0', 'turn:host:65536', 'turns:host?transport=udp', 'stun:example.com:3478']) {
    assert.throws(() => turnServer({ ...config, address }), /TURN/);
  }
  assert.throws(() => turnServer({ ...config, address: 'example.com', password: '' }), /密码/);
});

function sample(ports = [5001, 5000]) {
  const address = '192.0.2.1';
  const local = ports.map((port, i) => ({
    port, address, priority: 1694498815, sdpMid: '0', usernameFragment: 'test',
    candidate: 'candidate:' + i + ' 1 udp 1694498815 ' + address + ' ' + port + ' typ srflx raddr 0.0.0.0 rport 0',
    toJSON() { return { candidate: this.candidate, sdpMid: this.sdpMid, usernameFragment: this.usernameFragment }; },
  }));
  const report = new Map(local.map((c, i) => [i, {
    type: 'local-candidate', id: i, candidateType: 'srflx', protocol: 'udp',
    address, port: c.port, url: 'stun:s' + i + '.example:3478',
  }]));
  report.set('remote', { type: 'remote-candidate', candidateType: 'srflx', protocol: 'udp', address: '198.51.100.1' });
  report.set('pair', {
    type: 'candidate-pair', localCandidateId: 'host', remoteCandidateId: 'remote',
    state: 'in-progress', requestsSent: 12, requestsReceived: 0, responsesReceived: 0, responsesSent: 0,
  });
  return { local, report };
}

test('同一地址连续映射且双向无应答时，保留原 ICE 参数并降低补充候选的优先级', () => {
  const { local, report } = sample();
  const { candidate } = adjacentMapping(local, report);
  const parts = candidate.candidate.split(' ');
  assert.equal(parts[4], local[0].address);
  assert.equal(parts[5], '5002');
  assert.ok(Number(parts[3]) < local[0].priority);
  assert.equal(candidate.usernameFragment, local[0].usernameFragment);
  assert.equal(candidate.sdpMid, local[0].sdpMid);
  assert.equal(local[0].port, 5001);
});

test('不对不完整、跨地址、非连续或已有应答的连接补充候选', () => {
  for (const ports of [[5000], [5000, 5002], [5000, 5001, 5002], [65534, 65535]]) {
    const { local, report } = sample(ports);
    assert.equal(adjacentMapping(local, report).candidate, undefined);
  }
  for (const patch of [{ requestsReceived: 1 }, { responsesReceived: 1 }, { responsesReceived: undefined }, { requestsSent: 0 }]) {
    const { local, report } = sample();
    Object.assign(report.get('pair'), patch);
    assert.equal(adjacentMapping(local, report).candidate, undefined);
  }
  const { local, report } = sample();
  report.get(1).url = report.get(0).url;
  assert.equal(adjacentMapping(local, report).reason, 'stun-samples-unconfirmed');
  local[0].address = '192.0.2.2';
  assert.equal(adjacentMapping(local, report).reason, 'different-sources');
});

test('失败清空候选对后，诊断仍保留最后探测计数和两端可匹配的 offerId', async () => {
  const events = [];
  globalThis.window = { setTimeout, clearTimeout, lumenDesktop: { recordDiagnostic: (event, fields) => events.push({ event, fields }) } };
  const { report } = sample();
  const pc = {
    getStats: async () => report, getConfiguration: () => ({}), addEventListener() {},
    localDescription: { type: 'offer' }, remoteDescription: { type: 'answer' }, iceConnectionState: 'checking',
  };
  const trace = observeRtc(pc, 'a', 'b');
  try {
    trace.signal('out', { kind: 'offer', sdp: 'o=- 12345 2 IN IP4 192.0.2.1' }, true);
    trace.signal('in', { kind: 'ice', candidate: {} });
    trace.signal('out', { kind: 'ice', candidate: {} }, true);
    await trace.snapshot('checking');
    report.clear();
    pc.iceConnectionState = 'failed';
    await trace.snapshot('failed');
  } finally {
    trace.stop();
    delete globalThis.window;
  }
  const summary = events.find(e => e.event === 'rtc.summary').fields;
  assert.equal(summary.offerId, '12345');
  assert.equal(summary.stage, 'ice-no-reply');
  assert.equal(summary.requestsSent, 12);
  assert.doesNotMatch(JSON.stringify(events), /192\.0\.2\.1|198\.51\.100\.1|o=-|\.example/);
});
