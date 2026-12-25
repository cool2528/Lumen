import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';

// Node 房间和本地 Worker 使用相同的收件人、信令和锁房约定。
export async function checkRoomProtocol(base) {
  const sockets = [];
  const join = async (room, id) => {
    const url = new URL('/ws?room=' + room, base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    sockets.push(ws);
    const messages = [];
    ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
    const send = msg => ws.send(JSON.stringify(msg));
    const wait = async predicate => {
      const signal = AbortSignal.timeout(8000);
      while (!messages.some(predicate)) await once(ws, 'message', { signal });
      return messages.find(predicate);
    };
    await once(ws, 'open');
    send({ t: 'join', room, peer: { id, name: id } });
    const welcome = await wait(m => m.t === 'welcome' || m.t === 'error');
    assert.equal(welcome.t, 'welcome', welcome.code);
    return { ws, send, wait, messages, welcome, id: welcome.you.id };
  };
  try {
    const owner = await join('LOCK47', 'owner');
    owner.send({ t: 'lock', locked: true });
    await owner.wait(m => m.t === 'locked' && m.locked);
    owner.send({ t: 'leave' });
    owner.ws.close();
    await once(owner.ws, 'close');
    const a = await join('LOCK47', 'first');
    assert.equal(a.welcome.locked, false, '最后一人主动离开后房间仍被锁定');
    const [b, c] = await Promise.all([join('LOCK47', 'sameid'), join('LOCK47', 'sameid')]);
    assert.notEqual(b.id, c.id, '同一浏览器并发入房要分配不同的设备编号');
    const file = { id: 'targetfile01', mode: 'p2p', name: 'direct.bin', size: 42, mime: 'application/octet-stream' };
    a.send({ t: 'signal', to: a.id, data: { kind: 'native-offer', code: 'self' } });
    a.send({ t: 'chat', kind: 'file', file, to: [b.id] });
    a.send({ t: 'signal', to: b.id, data: { kind: 'file-cancel', fileId: file.id } });
    a.send({ t: 'chat', kind: 'text', text: '同步检查' });
    await Promise.all([a, b, c].map(p => p.wait(m => m.record?.text === '同步检查')));
    const files = p => p.messages.filter(m => m.record?.file?.id === file.id).length;
    const signals = p => p.messages.filter(m => m.t === 'signal').map(m => m.data.kind);
    assert.deepEqual([files(a), files(b), files(c)], [1, 1, 0]);
    assert.deepEqual([signals(a), signals(b), signals(c)], [[], ['file-cancel'], []]);
    const late = await join('LOCK47', 'late');
    assert.ok(!late.welcome.history.some(m => m.file?.id === file.id));
    console.log('✓ 空房自动解锁，同设备并发入房不串号，定向卡片和取消只给原收件人');
  } finally {
    for (const ws of sockets) ws.close();
  }
}
