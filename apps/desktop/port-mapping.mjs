import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { BlockList, isIPv4 } from 'node:net';
import { promisify } from 'node:util';

export const AUTO_UDP_RANGE = { min: 48328, max: 48583 };
const run = promisify(execFile);
const nonPublicAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) nonPublicAddresses.addSubnet(address, prefix);

function isPublicIPv4(address) {
  return typeof address === 'string' && isIPv4(address) && !nonPublicAddresses.check(address);
}

async function findDefaultGateway() {
  const options = { timeout: 1500, maxBuffer: 256 * 1024, windowsHide: true };
  if (process.platform === 'darwin') {
    const { stdout } = await run('/sbin/route', ['-n', 'get', '-inet', 'default'], options);
    return /\bgateway:\s+(\d+(?:\.\d+){3})\s/.exec(stdout)?.[1];
  }
  if (process.platform === 'win32') {
    const { stdout } = await run('route.exe', ['PRINT', '-4'], options);
    const routes = [...stdout.matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+(?:\.\d+){3})\s+\d+(?:\.\d+){3}\s+(\d+)\s*$/gm)];
    return routes.sort((a, b) => Number(a[2]) - Number(b[2]))[0]?.[1];
  }
  if (process.platform === 'linux') {
    const routes = (await readFile('/proc/net/route', 'utf8')).split('\n').slice(1).map(line => line.trim().split(/\s+/));
    const best = routes.filter(([, destination, gateway, flags, , , , mask]) => destination === '00000000' &&
      mask === '00000000' && /^[\da-f]{8}$/i.test(gateway) && (parseInt(flags, 16) & 3) === 3)
      .sort((a, b) => Number(a[6]) - Number(b[6]))[0];
    if (best) return Buffer.from(best[2], 'hex').reverse().join('.');
  }
}

async function withGateway(gateway, controlPort, action) {
  const socket = createSocket('udp4');
  socket.on('error', () => {});
  try {
    const connected = once(socket, 'connect');
    socket.connect(controlPort, gateway);
    await connected;
    return await action(socket);
  } catch {
    return null;
  } finally {
    try { socket.close(); } catch { /* The socket may have failed to bind. */ }
  }
}

function exchange(socket, request, read, timeoutMs) {
  return new Promise(resolve => {
    const finish = (response) => {
      clearTimeout(retry);
      clearTimeout(timeout);
      socket.removeListener('message', receive);
      socket.removeListener('error', failed);
      resolve(response);
    };
    const receive = (packet) => {
      const result = read(packet);
      if (result !== undefined) finish(result);
    };
    const failed = () => finish(null);
    const send = () => socket.send(request, err => { if (err) failed(); });
    const retry = setTimeout(send, Math.floor(timeoutMs / 2));
    const timeout = setTimeout(failed, timeoutMs);
    socket.on('message', receive);
    socket.once('error', failed);
    send();
  });
}

function writeIPv4Mapped(packet, offset, address) {
  packet.writeUInt16BE(0xffff, offset + 10);
  Buffer.from(address.split('.').map(Number)).copy(packet, offset + 12);
}

function pcpMap(socket, port, nonce, lifetime, previous, timeoutMs) {
  const request = Buffer.alloc(60);
  request[0] = 2;
  request[1] = 1;
  request.writeUInt32BE(lifetime, 4);
  writeIPv4Mapped(request, 8, socket.address().address);
  nonce.copy(request, 24);
  request[36] = 17; // UDP
  request.writeUInt16BE(port, 40);
  request.writeUInt16BE(previous?.port || port, 42);
  writeIPv4Mapped(request, 44, previous?.address || '0.0.0.0');
  return exchange(socket, request, (packet) => {
    if (packet.length < 4 || packet[1] !== 0x81) return;
    if (packet[0] === 0 && packet.readUInt16BE(2) === 1) return 'unsupported';
    if (packet[0] !== 2 || packet.length < 24) return;
    if (packet[3] !== 0) return packet[3] === 1 ? 'unsupported' : false;
    if (packet.length < 60 || !packet.subarray(24, 36).equals(nonce) || packet[36] !== 17 ||
        packet.readUInt16BE(40) !== port) return;
    const ipv4 = packet.subarray(44, 54).every(byte => byte === 0) && packet.readUInt16BE(54) === 0xffff;
    return { address: ipv4 ? packet.subarray(56, 60).join('.') : null, port: packet.readUInt16BE(42), lifetime: packet.readUInt32BE(4) };
  }, timeoutMs);
}

function pmpAddress(socket, timeoutMs) {
  return exchange(socket, Buffer.alloc(2), (packet) => {
    if (packet.length < 8 || packet[0] !== 0 || packet[1] !== 0x80) return;
    if (packet.readUInt16BE(2) !== 0) return false;
    if (packet.length >= 12) return packet.subarray(8, 12).join('.');
  }, timeoutMs);
}

function pmpMap(socket, port, address, lifetime, previous, timeoutMs) {
  const request = Buffer.alloc(12);
  request[1] = 1;
  request.writeUInt16BE(port, 4);
  request.writeUInt16BE(lifetime ? previous?.port || port : 0, 6);
  request.writeUInt32BE(lifetime, 8);
  return exchange(socket, request, (packet) => {
    if (packet.length < 8 || packet[0] !== 0 || packet[1] !== 0x81) return;
    if (packet.readUInt16BE(2) !== 0) return false;
    if (packet.length < 16 || packet.readUInt16BE(8) !== port) return;
    return { address, port: packet.readUInt16BE(10), lifetime: packet.readUInt32BE(12) };
  }, timeoutMs);
}

async function mapPort(gateway, controlPort, port, candidateAddress, lifetime, timeoutMs) {
  if (!gateway || !isIPv4(gateway)) return null;
  return withGateway(gateway, controlPort, async socket => {
    const localAddress = socket.address().address;
    if ((candidateAddress && localAddress !== candidateAddress) || isPublicIPv4(localAddress)) return null;
    const nonce = randomBytes(12);
    let method = 'pcp';
    let mapping = await pcpMap(socket, port, nonce, lifetime, null, timeoutMs);
    if (mapping === null || mapping === 'unsupported') {
      method = 'nat-pmp';
      const address = await pmpAddress(socket, timeoutMs);
      if (!isPublicIPv4(address)) return null;
      mapping = await pmpMap(socket, port, address, lifetime, null, timeoutMs);
    }
    if (!mapping || !mapping.port || !mapping.lifetime) return null;

    const change = (connection, seconds) => method === 'pcp'
      ? pcpMap(connection, port, nonce, seconds, mapping, timeoutMs)
      : pmpMap(connection, port, mapping.address, seconds, mapping, timeoutMs);
    if (!isPublicIPv4(mapping.address)) {
      await change(socket, 0);
      return null;
    }

    const update = (seconds) => withGateway(gateway, controlPort, connection => {
      if (connection.address().address !== localAddress) return null;
      return change(connection, seconds);
    });
    return {
      localAddress,
      method,
      get mapping() { return mapping; },
      async renew() {
        const renewed = await update(lifetime);
        if (!renewed?.port || !renewed.lifetime) return false;
        mapping = renewed;
        return isPublicIPv4(mapping.address);
      },
      close: () => update(0),
    };
  });
}

export function createPortMapper({ findGateway = findDefaultGateway, controlPort = 5351, lifetime = 120, timeoutMs = 850 } = {}) {
  const entries = new Map();
  let gateway;
  let gatewayExpires = 0;

  function close(port, entry) {
    if (entry.closing) return entry.closing;
    clearTimeout(entry.timer);
    entry.owners.clear();
    entry.closing = entry.operation.then(() => entry.lease?.close()).finally(() => entries.delete(port));
    return entry.closing;
  }

  function scheduleRenewal(entry, ms) {
    if (entry.closing) return;
    entry.timer = setTimeout(() => {
      entry.operation = entry.lease.renew().then(ok => {
        scheduleRenewal(entry, ok ? Math.max(500, entry.lease.mapping.lifetime * 500) : 5000);
      });
    }, ms);
    entry.timer.unref();
  }

  async function acquire(owner, port, localAddress) {
    let entry = entries.get(port);
    if (entry?.closing) return null;
    if (!entry) {
      if (Date.now() >= gatewayExpires) {
        gateway = Promise.resolve().then(findGateway).catch(() => null);
        gatewayExpires = Date.now() + 5000;
      }
      entry = { owners: new Set(), lease: null, operation: null, timer: null, closing: null };
      entries.set(port, entry);
      entry.operation = gateway.then(address => mapPort(address, controlPort, port, localAddress, lifetime, timeoutMs)).then(lease => {
        entry.lease = lease;
        if (lease) scheduleRenewal(entry, Math.max(500, lease.mapping.lifetime * 500));
        else if (!entry.closing) entries.delete(port);
      });
    }
    entry.owners.add(owner);
    await entry.operation;
    const lease = entry.lease;
    if (!entry.owners.has(owner) || !lease) return null;
    if ((localAddress && lease.localAddress !== localAddress) || !isPublicIPv4(lease.mapping.address)) {
      entry.owners.delete(owner);
      if (!entry.owners.size) void close(port, entry);
      return null;
    }
    return { address: lease.mapping.address, port: lease.mapping.port, method: lease.method };
  }

  function release(owner) {
    for (const [port, entry] of entries) {
      if (entry.owners.delete(owner) && !entry.owners.size) void close(port, entry);
    }
  }

  function clear() {
    gatewayExpires = 0;
    if (!entries.size) return null;
    return Promise.all([...entries].map(([port, entry]) => close(port, entry)));
  }

  return { acquire, release, clear };
}
