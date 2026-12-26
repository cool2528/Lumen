// node --import tsx --test scripts/rtc.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileAudience } from '../packages/shared/src/index.ts';
import { adjacentMapping } from '../apps/web/src/lib/iceMapping.ts';
import { observeRtc } from '../apps/web/src/lib/diagnostics.ts';
import { Delivery, describeRoutes, phaseInfo, sampleRate } from '../apps/web/src/lib/delivery.ts';
import { meshPlan, meshSupport } from '../apps/web/src/lib/mesh.ts';
import { nativeToken, releaseSource } from '../apps/web/src/lib/fileSource.ts';
import { DIRECT_ACK, FLOW_WINDOW, TURN_ACK, TURN_WINDOW, FlowWindow } from '../apps/web/src/lib/flowWindow.ts';
import { nativeTurnServer, turnServer } from '../apps/web/src/lib/turn.ts';
import { NetworkMetrics } from '../apps/web/src/lib/networkMetrics.ts';
import { invitationUrl, parseRoomTarget } from '../apps/web/src/lib/invitation.ts';
import { RoomConnection } from '../apps/web/src/lib/roomConnection.ts';
import { issueManagedTurn, turnProvider } from '../apps/worker/src/managedTurn.ts';

test('文件诊断区分实际直连、加密转发和多人混合路径', () => {
  assert.deepEqual(describeRoutes(['room']), { engine: 'room', route: 'relay' });
  assert.deepEqual(describeRoutes(['easytier', 'easytier']), { engine: 'easytier', route: 'direct' });
  assert.deepEqual(describeRoutes(['quic', 'room']), { engine: 'quic,room', route: 'mixed' });
  assert.equal(describeRoutes(['webview', 'rtc']).route, 'direct');
  assert.equal(describeRoutes(['akkio']).route, 'relay');
  assert.equal(describeRoutes(['tailscale']).route, 'tailnet');
  assert.equal(describeRoutes(['native-turn', 'turn']).route, 'turn');
});

test('只选择双方共同可用的应用内组网线路，时区仅决定备用顺序', () => {
  const local = { meshAvailable: true, nativeRtc: true, nativeMesh: 'auto', tailscaleAuthorized: true };
  const both = meshSupport(local, true);
  const easy = meshSupport({ ...local, tailscaleAuthorized: false }, true);
  assert.deepEqual(meshPlan('a','b',both,both,'Asia/Shanghai').backups, ['easytier','tailscale']);
  assert.deepEqual(meshPlan('b','a',both,both,'Europe/Berlin').backups, ['tailscale','easytier']);
  assert.deepEqual(meshPlan('a','b',both,easy,'America/New_York').backups, ['easytier']);
  assert.deepEqual(meshPlan('a','b',both,undefined,'Asia/Shanghai').backups, []);
  assert.deepEqual(meshSupport(local, false), easy);
  assert.equal(meshSupport({ ...local, nativeMesh:'off' }, true), undefined);
  assert.equal(meshSupport({ ...local, nativeRtc:false }, true), undefined);
  assert.equal(meshSupport({ ...local, meshAvailable:false }, true), undefined);
});

test('加密转发需要房间和两端都支持，只能排在直连与可用专网之后', () => {
  const modern = { tailscale:true, room:true };
  const legacy = { tailscale:true };
  assert.deepEqual(meshPlan('a','b',modern,modern,'Asia/Shanghai').backups, ['easytier','tailscale','room']);
  assert.deepEqual(meshPlan('a','b',modern,legacy,'Asia/Shanghai').backups, ['easytier','tailscale']);
  assert.deepEqual(meshPlan('b','a',legacy,modern,'Asia/Shanghai').backups, ['easytier','tailscale']);
});

test('仅云端双方都选择 Akkio 才允许公共中转', () => {
  const config = { nativeRtc:true, nativeMesh:'akkio', meshAvailable:true };
  const consent = meshSupport(config, true);
  const localOnly = meshSupport(config, false);
  const automatic = meshSupport({ ...config, nativeMesh:'auto' }, true);
  assert.deepEqual(meshPlan('a','b',consent,consent), { first:'akkio', backups:['easytier'] });
  for (const other of [localOnly, automatic]) {
    assert.deepEqual(meshPlan('a','b',consent,other), { first:undefined, backups:['easytier'] });
    assert.deepEqual(meshPlan('b','a',other,consent), { first:undefined, backups:['easytier'] });
  }
});

test('双方偏好不同仍能达成一致，单端授权不会触发 Tailscale', () => {
  const left = { tailscale:true, prefer:'tailscale' };
  const right = { tailscale:true, prefer:'easytier' };
  const plan = { first:'tailscale', backups:['easytier'] };
  assert.deepEqual(meshPlan('a','b',left,right,'Europe/London'), plan);
  assert.deepEqual(meshPlan('b','a',right,left,'Asia/Shanghai'), plan);
  assert.deepEqual(meshPlan('b','a',{ ...right, tailscale:false },left), { first:'easytier', backups:[] });
});

function mockRoomSockets(t) {
  const saved = { window: globalThis.window, document: globalThis.document, WebSocket: globalThis.WebSocket };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const tick = ms => t.mock.timers.tick(ms);
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval });
  globalThis.document = new EventTarget();
  const sockets = [];
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data).t); }
    message(t) { this.onmessage({ data: JSON.stringify({ t }) }); }
    close(code) { this.readyState = 3; this.onclose({ code }); }
  };
  return { tick, sockets };
}

test('入房超时、唤醒探测和恢复联网复用一条连接，锁房和主动离开后停止重连', t => {
  const { tick, sockets } = mockRoomSockets(t);
  const lost = [], delivered = [];
  const room = new RoomConnection('ws://fixture.invalid', {
    join() {}, countdown() {}, interrupted: code => lost.push(code), message: (_, msg) => delivered.push(msg.t),
  });
  room.start();
  tick(12_000);
  assert.deepEqual(lost, [4000]);
  tick(1000);
  assert.equal(sockets.length, 2);
  sockets[0].message('welcome');
  assert.deepEqual(delivered, []);
  sockets[1].message('welcome');
  document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(sockets[1].sent, ['ping']);
  sockets[1].message('pong');
  tick(20_000);
  assert.deepEqual(sockets[1].sent, ['ping', 'ping']);
  tick(12_000);
  assert.deepEqual(lost, [4000, 4000]);
  window.dispatchEvent(new Event('online'));
  tick(2000);
  assert.equal(sockets.length, 3);
  sockets[2].close(4003);
  window.dispatchEvent(new Event('online'));
  tick(30_000);
  assert.equal(sockets.length, 3);
  assert.equal(room.reconnect(), true);
  assert.equal(room.reconnect(), false);
  sockets[3].close(1006);
  room.stop();
  window.dispatchEvent(new Event('online'));
  tick(30_000);
  assert.equal(sockets.length, 4);
});

test('云端断心跳后切原生线路，握手与入房分别计时，离房后忽略迟到的原生端点', async t => {
  const { tick, sockets } = mockRoomSockets(t);
  const stages = [], opened = [];
  const url = 'wss://fixture.invalid/ws?room=ABC123';
  const local = 'ws://127.0.0.1:13245/once';
  let accept;
  window.lumenDesktop = { openRoomSocket(origin, room) {
    opened.push([origin, room]);
    return new Promise(resolve => { accept = resolve; });
  } };
  const room = new RoomConnection(url, {
    join() {}, countdown() {}, interrupted: (_, stage) => stages.push(stage), message() {},
  });
  room.start();
  sockets[0].onopen();
  sockets[0].message('welcome');
  tick(20_000);
  tick(12_000);
  assert.deepEqual(stages, ['heartbeat']);
  tick(1000);
  window.dispatchEvent(new Event('online'));
  assert.deepEqual(opened, [['https://fixture.invalid', 'ABC123']]);
  accept(local);
  await Promise.resolve();
  assert.equal(sockets[1].url, local);
  tick(9000);
  sockets[1].onopen();
  tick(6000);
  assert.equal(stages.length, 1);
  sockets[1].message('welcome');
  sockets[0].close(1006);
  assert.equal(room.socket, sockets[1]);
  sockets[1].close(1006);
  tick(1000);
  assert.equal(sockets[2].url, url);
  tick(12_000);
  tick(2000);
  assert.deepEqual(stages, ['heartbeat', 'online', 'connect']);
  assert.equal(opened.length, 2);
  room.stop();
  accept(local);
  await Promise.resolve();
  assert.equal(sockets.length, 3);
});

test('实时卡片只保留已选在线成员，无效名单不会变成公开广播', () => {
  const online = () => ['sender', 'peer', 'other'];
  for (const mode of ['p2p', 'turn', 'live']) {
    const record = { from: 'sender', kind: 'file', file: { mode } };
    assert.equal(fileAudience(record, undefined, online), undefined);
    for (const to of [[], null, 'peer', [false, {}, 'left']]) {
      assert.deepEqual(fileAudience(record, to, online), new Set(['sender']));
    }
    const to = Array.from({ length: 10000 }, (_, i) => 'unknown' + i);
    to.push('peer', 'peer');
    assert.deepEqual(fileAudience(record, to, online), new Set(['sender', 'peer']));
  }
});

test('批量发送以点击时看到的收件人为准，后加入者不能替代原收件人', () => {
  const first = { id: 'p1', name: '甲' }, stranger = { id: 'p2', name: '乙' };
  const batch = new Delivery([first]);
  assert.equal(batch.pending([stranger]), null);
  assert.deepEqual(batch.pending([first, stranger]), [first]);
});

test('按文件大小筛选收件人，恰好达到上限或未声明时仍可发送，重试不扩大范围', () => {
  const group = [
    { id: 'web', name: '网页', receiveLimit: 20 },
    { id: 'mobile', name: '手机', receiveLimit: 21 },
    { id: 'desktop', name: '电脑' },
  ];
  const batch = new Delivery(group, 21);
  assert.deepEqual(batch.skipped, [{ name: '网页', limit: 20 }]);
  assert.deepEqual(batch.pending(group).map(p => p.id), ['mobile', 'desktop']);
  batch.update('mobile', 21, 21);
  assert.equal(batch.fraction, 0.5);
  assert.deepEqual(batch.pending(group).map(p => p.id), ['desktop']);
  assert.deepEqual(new Delivery([group[0]], 21).pending(group), []);
});

test('房间号和完整邀请保留目的地，错误输入不会被截成别的房间', () => {
  assert.deepEqual(parseRoomTarget(' ab c-123 '), { room: 'ABC123' });
  for (const origin of ['http://192.168.1.7:8888', 'https://lumen.example', 'http://[fd00::2]:8080']) {
    assert.deepEqual(parseRoomTarget(invitationUrl(origin, 'abc123')), { origin, room: 'ABC123' });
  }
  for (const invalid of ['', '----', 'A'.repeat(25), 'https://example.com', 'https://a/b?room=x',
    'https://a/?room=x&room=y', 'http://a/?room=%26', 'https://user:secret@a/?room=ABCD',
    'https://a/?room=', 'file:///x?room=A', 'javascript:alert(1)', 'https://a/?room=x#other']) {
    assert.equal(parseRoomTarget(invalid), null, invalid);
  }
});

function mockWindow(t) {
  const original = { window: globalThis.window, location: globalThis.location };
  globalThis.location = { origin: 'http://localhost' };
  globalThis.window = { location: globalThis.location };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
}

// 用内存通道只改一处数据或控制帧，仍走实际的浏览器收发逻辑。
async function channelPair(t, { intercept = x => x, writer } = {}) {
  mockWindow(t);
  const { RtcManager } = await import('../apps/web/src/lib/rtc.ts');
  const chunks = [], completed = [], errors = [], controls = [], aborted = [], pauses = [];
  const receiver = new RtcManager('receiver', {
    onIncomingStart: async () => writer ?? {
      write: async data => chunks.push(Buffer.from(data)),
      finish: async () => ({ onDisk: false }),
      abort: async discard => aborted.push(discard),
    },
    onIncomingProgress() {},
    onIncomingPause: (_, id, paused) => pauses.push(paused),
    onIncomingDone: (_, meta) => completed.push(meta.id),
    onIncomingError: (_, id, reason, senderCancelled) => errors.push({ reason, senderCancelled }),
  });
  const sender = new RtcManager('sender', {});
  const link = peerId => ({ peerId, mode: 'p2p', closed: false, queue: [], recv: null, outgoing: null });
  const a = link('receiver'), b = link('sender');
  const dc = (manager, dest) => ({
    readyState: 'open', bufferedAmount: 0,
    send(data) {
      if (typeof data === 'string') {
        const msg = intercept(JSON.parse(data));
        controls.push(msg);
        data = JSON.stringify(msg);
      } else data = intercept(data.slice());
      queueMicrotask(() => manager.onChannelMessage(dest, data));
    },
  });
  a.dc = dc(receiver, b);
  b.dc = dc(sender, a);
  sender.links.set('receiver', a);
  t.after(() => {
    sender.dispose();
    receiver.dispose();
  });
  return {
    chunks, completed, errors, controls, aborted, pauses,
    channel: a.dc,
    pause: paused => sender.pauseFile('samplefile01', paused),
    cancel: () => sender.cancelFile('samplefile01'),
    send: bytes => sender.sendOne(a, { id: 'samplefile01', file: new File([bytes], 'test.bin') }),
  };
}

test('WebRTC 缓冲区积压时取消立即唤醒发送方，后续文件仍可发送', async t => {
  const pair = await channelPair(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  pair.channel.bufferedAmount = 8 * 1024 * 1024;
  const pending = pair.send(Buffer.from('cancel'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pair.controls.at(-1).k, 'ready');
  pair.cancel();
  const rejected = assert.rejects(pending, /传输已取消/);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(pair.controls.some(m => m.k === 'abort' && m.reason === '传输已取消'));
  await rejected;
  assert.deepEqual(pair.aborted, [true]);
  assert.deepEqual(pair.errors, [{ reason: '对方已取消发送', senderCancelled: true }]);
  pair.channel.bufferedAmount = 0;
  await pair.send(Buffer.from('next'));
  assert.equal(Buffer.concat(pair.chunks).toString(), 'next');
});

test('WebRTC 内容被修改或最终摘要缺失时双方都不能报成功', async t => {
  for (const change of ['bytes', 'digest']) {
    await t.test(change, async inner => {
      const pair = await channelPair(inner, { intercept(data) {
        if (change === 'bytes' && data instanceof Uint8Array) data[0] ^= 1;
        if (change === 'digest' && data.k === 'done') delete data.sha256;
        return data;
      } });
      await assert.rejects(pair.send(Buffer.from('test contents')), /校验失败/);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(pair.completed, []);
      assert.deepEqual(pair.aborted, [true]);
      assert.equal(pair.errors[0].senderCancelled, false, '完整性失败允许重新发送');
      assert.equal(pair.controls.some(m => m.k === 'complete'), false);
    });
  }
});

test('WebRTC 续传校验前缀，内容变化时自动从零开始，再核对完整摘要', async t => {
  const source = Buffer.alloc(1024 * 1024 + 299, 0xa5);
  const hash = data => createHash('sha256').update(data).digest('hex');
  for (const changed of [true, false]) {
    await t.test(changed ? '同大小新内容' : '相同内容', async inner => {
      const prefix = Buffer.alloc(12345, changed ? 0x5a : 0xa5);
      const chunks = [prefix];
      const writer = {
        verifies: true, resumeOffset: prefix.length, prefixSha256: hash(prefix),
        restart: async () => { chunks.length = 0; },
        write: async data => chunks.push(Buffer.from(data)),
        finish: async expected => {
          assert.equal(hash(Buffer.concat(chunks)), expected);
          return { onDisk: true };
        },
      };
      const pair = await channelPair(inner, { writer });
      await pair.send(source);
      assert.equal(pair.controls.filter(m => m.k === 'restart').length, changed ? 1 : 0);
      assert.deepEqual(Buffer.concat(chunks), source);
      assert.equal(pair.controls.at(-1).sha256, hash(source));
      assert.equal(pair.completed.length, 1);
    });
  }
});

test('WebRTC 暂停期间不再发送数据，恢复后沿用同一传输和最终校验', async t => {
  const pair = await channelPair(t);
  const bytes = Buffer.alloc(2 * FLOW_WINDOW + 1, 0xf1);
  const pending = pair.send(bytes);
  pair.pause(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pair.pauses, [true]);
  assert.equal(pair.chunks.length, 0);
  pair.pause(false);
  await pending;
  assert.deepEqual(pair.pauses, [true, false]);
  assert.equal(pair.controls.filter(m => m.k === 'meta').length, 1);
  assert.equal(pair.completed.length, 1);
  assert.deepEqual(Buffer.concat(pair.chunks), bytes);
});

test('直连按落盘确认调整窗口，兼容旧端和中继的固定窗口', async t => {
  const pair = await channelPair(t);
  await pair.send(Buffer.alloc(FLOW_WINDOW + 1));
  assert.equal(pair.controls.find(m => m.k === 'meta').window, 1);
  assert.equal(pair.controls.find(m => m.k === 'ready').ackEvery, DIRECT_ACK);
  assert.deepEqual(pair.controls.filter(m => m.k === 'ack').map(m => m.received),
    [DIRECT_ACK, DIRECT_ACK * 2, DIRECT_ACK * 3, FLOW_WINDOW, FLOW_WINDOW + 1]);
  const window = new FlowWindow();
  let offset = 12345, now = 0;
  window.ready('p2p', DIRECT_ACK, offset, now);
  window.acknowledge(offset + DIRECT_ACK, ++now);
  assert.equal(window.limit, FLOW_WINDOW);
  for (let i = 0; i < 16; i++) window.acknowledge(offset += window.limit, now += 100);
  assert.equal(window.limit, FLOW_WINDOW * 4);
  for (let i = 0; i < 6; i++) window.acknowledge(offset += window.limit, now += 1500);
  assert.equal(window.limit, FLOW_WINDOW / 2);
  for (const [mode, ack, expected] of [
    ['p2p', undefined, FLOW_WINDOW], ['live', DIRECT_ACK, FLOW_WINDOW],
    ['turn', TURN_ACK, TURN_WINDOW], ['turn', undefined, FLOW_WINDOW],
  ]) {
    window.ready(mode, ack, 0, 0);
    window.acknowledge(FLOW_WINDOW, 50);
    assert.equal(window.limit, expected);
  }
});

test('旧版 flow 首传可以完成，不接续未经验证的旧版断点', async t => {
  for (const offset of [0, 3]) {
    await t.test(String(offset), async inner => {
      const pair = await channelPair(inner, { intercept(msg) {
        if (msg.k === 'meta') { delete msg.integrity; delete msg.window; }
        if (msg.k === 'ready') msg.offset = offset;
        return msg;
      } });
      if (offset) {
        await assert.rejects(pair.send('hello world'), /校验断点/);
        assert.equal(pair.chunks.length, 0);
      } else {
        await pair.send('hello world');
        assert.equal(pair.controls.find(m => m.k === 'ready').ackEvery, FLOW_WINDOW);
        assert.equal(Buffer.concat(pair.chunks).toString(), 'hello world');
        assert.equal(pair.completed.length, 1);
      }
    });
  }
});

test('原生候选解析不依赖系统 RTC，保留双栈和实际 UDP 端口', async t => {
  const previous = { window: globalThis.window, location: globalThis.location };
  globalThis.location = { origin: 'http://localhost' };
  globalThis.window = { location: globalThis.location };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  const { nativeCandidate } = await import('../apps/web/src/lib/rtcPorts.ts');
  const v6 = nativeCandidate({ candidate: 'candidate:1 1 UDP 2116026367 2001:db8::1 3456 typ host', sdpMid: '0' });
  assert.equal(v6.address, '2001:db8::1');
  assert.equal(v6.port, 3456);
  const v4 = nativeCandidate({ candidate: 'a=candidate:2 1 udp 16777215 192.0.2.2 7890 typ srflx raddr 0.0.0.0 rport 0' }, 3456);
  assert.equal(v4.relatedPort, 3456);
  assert.equal(v4.port, 7890);
  assert.equal(nativeCandidate({ candidate: 'candidate:bad' }), undefined);
  const server = { username: 'test', credential: 'local', urls: [
    'turns:relay.test:443', 'turn:relay.test:3478?transport=tcp', 'turn:relay.test:3478?transport=udp',
  ] };
  assert.deepEqual(nativeTurnServer(server).urls, [server.urls[2]]);
  assert.equal(nativeTurnServer({ ...server, urls: server.urls.slice(0, 2) }), undefined);
});

test('按发送尝试和已确认成员分别统计直连和中继', t => {
  const previous = globalThis.window;
  globalThis.window = {};
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const metrics = new NetworkMetrics();
  metrics.connection('open', 10);
  metrics.connection('unavailable', 2000);
  metrics.connection('open', 20);
  for (const route of ['rtc', 'quic', 'webview', 'native-turn', 'tailscale']) metrics.complete(route);
  assert.deepEqual(metrics.snapshot(), {
    attempts: 3, opened: 2, direct: 3, relayed: 1, tailnet: 1, successPercent: 67, meanWaitMs: 15,
    relayPercent: 25, failures: { unavailable: 1 },
  });
});

test('频繁的 ACK 仍能显示速度，重新开始时不会把旧断点计入速度', () => {
  let sample = sampleRate(undefined, 9000, 0);
  for (let i = 1; i <= 3; i++) sample = sampleRate(sample, 9000 + i * 100, i * 100);
  assert.equal(sample.speedBps, 1000);
  assert.equal(sampleRate(sample, 0, 400).speedBps, undefined);
});

test('混合房间固定原收件人，重试只补发未确认成员，空文件也要等确认', () => {
  const delivery = new Delivery();
  const a = { id: 'desktop' }, b = { id: 'browser' }, late = { id: 'new' };
  assert.deepEqual(delivery.pending([]), []);
  assert.deepEqual(delivery.pending([a, b]), [a, b]);
  delivery.routes.set(a.id, 'quic');
  delivery.routes.set(b.id, 'rtc');
  assert.equal(delivery.directOnly, true);
  assert.deepEqual(delivery.update(a.id, 0, 0), { progress: 0.5, complete: false });
  assert.equal(delivery.directOnly, false);
  assert.equal(delivery.pending([a, late]), null);
  assert.deepEqual(delivery.snapshot().map(p => [p.route, p.delivered, p.error]),
    [['quic', true, undefined], ['rtc', false, '已离线']]);
  assert.deepEqual(delivery.pending([late, b]), [b]);
  assert.equal(delivery.snapshot()[1].error, undefined);
  assert.deepEqual(delivery.update(b.id, 0, 0), { progress: 1, complete: true });
  assert.deepEqual(delivery.pending([a, b, late]), []);
});

test('检查文件和等待确认不会计入送达进度，也不会盖住其他收件人的传输', () => {
  const delivery = new Delivery([{ id: 'a' }, { id: 'b' }]);
  const checking = { stage: 'preparing', bytes: 70, total: 100 };
  delivery.setPhase('a', checking);
  delivery.setPhase('b', checking);
  assert.equal(phaseInfo(delivery.phase).text, '正在检查文件 70%');
  assert.equal(delivery.fraction, 0);
  delivery.update('b', 40, 100);
  assert.equal(delivery.phase, undefined);
  assert.equal(delivery.fraction, .2);
  delivery.update('b', 100, 100);
  delivery.setPhase('a', { stage: 'confirming', bytes: 100, total: 100 });
  assert.equal(phaseInfo(delivery.phase).fraction, undefined);
  assert.equal(delivery.snapshot()[0].delivered, false);
  assert.equal(delivery.fraction, .5);
  assert.equal(delivery.update('a', 100, 100).complete, true);
  delivery.setPhase('a', checking);
  assert.equal(delivery.snapshot()[0].phase, undefined);
});

test('原生 WebRTC 接收方就绪后固定协议，聚合进度只计算每人最新确认', () => {
  const delivery = new Delivery();
  delivery.pending([{ id: 'a' }, { id: 'b' }]);
  delivery.routes.set('a', 'rtc');
  assert.equal(delivery.directOnly, false);
  delivery.update('a', 0, 100);
  assert.equal(delivery.directOnly, true);
  delivery.update('b', 100, 100);
  assert.deepEqual(delivery.update('a', 50, 100), { progress: 0.75, complete: false });
  assert.deepEqual(delivery.update('a', 80, 100), { progress: 0.9, complete: false });
  assert.equal(delivery.update('a', 100, 100).complete, true);
  assert.equal(delivery.directOnly, false);
});

test('QUIC 在暂存时暂停大文件也能让出队列，恢复时不会重复发送', async t => {
  mockWindow(t);
  const upload = Promise.withResolvers();
  const sent = [];
  Object.assign(window, { setTimeout, clearTimeout, lumenDesktop: { transport: {
    upload: () => upload.promise,
    command: async action => { if (action.op === 'send') sent.push(action); },
  } } });
  const { NativeTransport } = await import('../apps/web/src/lib/nativeTransport.ts');
  const native = new NativeTransport('self', { sendSignal: () => true });
  const link = native.create('peer', 'quic');
  clearTimeout(link.timer);
  link.open = true;
  const enqueue = (id, file) => native.enqueue('peer', 'quic', id, file, () => {}, assert.fail, () => {});
  enqueue('big', new File([new Uint8Array(512 * 1024)], 'paste.bin'));
  enqueue('small', { token: 'picked', name: 'small.txt', size: 1 });
  native.pause('big', true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.map(s => s.meta.id), ['small']);
  native.event({ kind: 'sent', session: link.session, id: 'small', attempt: sent[0].attempt });
  native.pause('big', false);
  upload.resolve({ token: 'staged' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.map(s => s.token), ['picked', 'staged']);
});

test('大 Blob 多路发送只暂存一次，取消与令牌返回同时发生仍释放源', async t => {
  const previous = globalThis.window;
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const file = new File([new Uint8Array(512 * 1024)], 'paste.bin');
  const calls = [];
  let signal;
  globalThis.window = { lumenDesktop: { transport: {
    upload: async (blob, abort) => { assert.equal(blob, file); signal = abort; calls.push('upload'); return { token: 'staged' }; },
    command: async action => calls.push(action),
  } } };
  const result = Promise.all([nativeToken(file), nativeToken(file)]);
  releaseSource(file);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await result, ['staged', 'staged']);
  assert.deepEqual(calls, ['upload', { op: 'release', token: 'staged' }]);
});

test('回环不可用时复用分块暂存，取消后停止写入并丢弃半成品', async t => {
  const previous = globalThis.window;
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const file = new File([new Uint8Array(3 * 1024 * 1024)], 'clip.bin');
  const calls = [];
  globalThis.window = { lumenDesktop: {
    receiveStart: async () => { calls.push('start'); return { token: 'writing' }; },
    receiveWrite: async () => { calls.push('write'); releaseSource(file); },
    receiveDiscard: async token => { calls.push('discard-' + token); },
    transport: { upload: async () => null },
  } };
  const results = await Promise.allSettled([nativeToken(file), nativeToken(file)]);
  for (const result of results) assert.equal(result.reason.name, 'AbortError');
  assert.deepEqual(calls, ['start', 'write', 'discard-writing']);
});

test('免费 TURN 只使用项目 API，按需签发并过滤返回字段与上游错误', async t => {
  const env = { RSTREAM_PROJECT_ID: 'project', RSTREAM_API_TOKEN: 'test-only' };
  assert.equal(turnProvider({}), null);
  assert.equal(turnProvider({ ...env, TURN_MONTHLY_BYTES: '0' }), null);
  assert.equal(turnProvider({ ...env, RSTREAM_PROJECT_ID: '../bad' }), null);
  const provider = turnProvider(env);
  const url = 'turn:relay.example.com:3478?transport=udp';
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({
    username: 'test', credential: 'temporary', urls: ['stun:example.com', url, 'https://example.com'], ttl: 600,
    extra: 'private upstream data',
  }));
  assert.deepEqual(await provider.issue(), {
    server: { urls: [url], username: 'test', credential: 'temporary' }, ttl: 600,
  });
  const [endpoint, init] = mock.mock.calls[0].arguments;
  assert.equal(endpoint, 'https://rstream.io/api/projects/tunnels/project/turn-server/credentials');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer test-only');
  assert.deepEqual(JSON.parse(init.body), { ttlSeconds: 600 });
  for (const [status, error] of [[401, 'config'], [429, 'rate'], [503, 'unavailable'], [200, 'unavailable']]) {
    mock.mock.mockImplementation(async () => new Response('private upstream data', { status }));
    assert.deepEqual(await provider.issue(), { error });
  }
});

test('免费 TURN 按接收人数预留额度，签发失败退还预算，跨月恢复', async () => {
  const state = new Map();
  const storage = { transaction: fn => fn({ get: k => state.get(k), put: (k,v) => state.set(k,v) }) };
  const grant = { server: { urls: ['turn:example.com'], username: 'test', credential: 'temporary' }, ttl: 600 };
  const provider = { budget: 4 * 1024 * 1024, issue: async () => grant };
  const request = { bytes: 1024 * 1024, recipients: 2, client: 'one' };
  const issue = (changes = {}, now = 0) => issueManagedTurn(storage, provider, { ...request, ...changes }, now);
  assert.deepEqual(await issue({ recipients: 0 }), { error: 'offline' });
  assert.deepEqual(await issue({ bytes: -1 }), { error: 'offline' });
  assert.deepEqual(await issue({ bytes: request.bytes + 1 }), { error: 'quota' });
  assert.deepEqual(await issueManagedTurn(storage, { ...provider, issue: async () => ({ error: 'config' }) }, request, 0), { error: 'config' });
  assert.deepEqual(await issue(), grant);
  assert.deepEqual(await issue({ client: 'two' }), { error: 'quota' });
  assert.doesNotMatch(JSON.stringify([...state.values()]), /temporary|username|credential/);
  const month = Date.UTC(1970, 1, 1);
  provider.budget = 5_000_000_000;
  for (let i = 0; i < 6; i++) assert.deepEqual(await issue({}, month), grant);
  assert.deepEqual(await issue({}, month), { error: 'rate' });
  assert.deepEqual(await issue({ client: 'two' }, month), grant);
  assert.deepEqual(await issue({}, month + 60_000), grant);
});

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
