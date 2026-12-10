import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AUTO_UDP_RANGE, createPortMapper } from '../apps/desktop/port-mapping.mjs';

const port = AUTO_UDP_RANGE.min;
const publicAddress = '45.65.75.85';
const publicPort = 50432;

async function gateway(t, reply) {
  const socket = createSocket('udp4');
  const listening = once(socket, 'listening');
  socket.bind(0, '127.0.0.1');
  await listening;
  const requests = [];
  socket.on('message', (packet, source) => {
    requests.push(packet);
    const response = reply(packet);
    if (response) socket.send(response, source.port, source.address);
  });
  const mapper = createPortMapper({ findGateway: () => '127.0.0.1', controlPort: socket.address().port, timeoutMs: 300 });
  t.after(async () => {
    await mapper.clear();
    socket.close();
  });
  return { mapper, requests };
}

function pcpReply(request, { address = publicAddress, lifetime = 120, result = 0 } = {}) {
  const reply = Buffer.alloc(60);
  reply[0] = 2;
  reply[1] = 0x81;
  reply[3] = result;
  reply.writeUInt32BE(request.readUInt32BE(4) ? lifetime : 0, 4);
  request.copy(reply, 24, 24, 42);
  reply.writeUInt16BE(publicPort, 42);
  reply.writeUInt16BE(0xffff, 54);
  Buffer.from(address.split('.').map(Number)).copy(reply, 56);
  return reply;
}

test('PCP maps the ICE port, shares the lease, renews it, and deletes it after the last peer leaves', async (t) => {
  const { mapper, requests } = await gateway(t, (packet) => pcpReply(packet, { lifetime: 1 }));
  const results = await Promise.all([mapper.acquire('one', port, '127.0.0.1'), mapper.acquire('two', port)]);
  assert.deepEqual(results, Array(2).fill({ address: publicAddress, port: publicPort, method: 'pcp' }));
  assert.equal(requests.length, 1);
  assert.equal(requests[0][36], 17);
  assert.equal(requests[0].readUInt16BE(40), port);
  mapper.release('one');
  for (let i = 0; i < 20 && requests.length < 2; i++) await delay(60);
  assert.equal(requests[1].readUInt32BE(4), 120);
  assert.equal(requests[1].readUInt16BE(42), publicPort);
  mapper.release('two');
  await mapper.clear();
  assert.equal(requests.at(-1).readUInt32BE(4), 0);
  assert.deepEqual(requests.at(-1).subarray(24, 36), requests[0].subarray(24, 36));
});

test('NAT-PMP is used for gateways without PCP and releases only the specified UDP port', async (t) => {
  const { mapper, requests } = await gateway(t, (packet) => {
    if (packet[0] === 2) return Buffer.from([0, 0x81, 0, 1, 0, 0, 0, 0]);
    if (packet[1] === 0) return Buffer.from([0, 0x80, 0, 0, 0, 0, 0, 0, ...publicAddress.split('.').map(Number)]);
    const reply = Buffer.alloc(16);
    reply[1] = 0x81;
    reply.writeUInt16BE(packet.readUInt16BE(4), 8);
    reply.writeUInt16BE(publicPort, 10);
    reply.writeUInt32BE(packet.readUInt32BE(8), 12);
    return reply;
  });
  assert.deepEqual(await mapper.acquire('one', port), { address: publicAddress, port: publicPort, method: 'nat-pmp' });
  await mapper.clear();
  assert.deepEqual(requests.map(packet => [packet[0], packet[1]]), [[2, 1], [0, 0], [0, 1], [0, 1]]);
  const deletion = requests.at(-1);
  assert.equal(deletion.readUInt16BE(4), port);
  assert.equal(deletion.readUInt16BE(6), 0);
  assert.equal(deletion.readUInt32BE(8), 0);
});

test('PCP access denial does not retry through NAT-PMP', async (t) => {
  const { mapper, requests } = await gateway(t, packet => pcpReply(packet, { result: 2 }));
  assert.equal(await mapper.acquire('one', port), null);
  assert.equal(requests.length, 1);
});

test('a CGNAT address is discarded and the unusable mapping is removed', async (t) => {
  const { mapper, requests } = await gateway(t, packet => pcpReply(packet, { address: '100.100.100.8' }));
  assert.equal(await mapper.acquire('one', port), null);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].readUInt32BE(4), 0);
});
