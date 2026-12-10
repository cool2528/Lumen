/** Real Electron/Worker integration checks for file transfers and saves. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'lumen-transfer-test-'));
const apps = [];
const sockets = new Set();
let worker;
let tailnetServer;
let proxy;
let workerLog = '';
let uploadCount = 0;
let proxyCount = 0;
let proxyAddress = '';

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// The STUN destination sees a different port than the one the user forwarded to the RTC socket.
async function startTestStun() {
  const interfaces = Object.values(os.networkInterfaces()).flat().filter(nic => nic?.family === 'IPv4');
  const local = interfaces.find(nic => !nic.internal);
  assert.ok(local, 'An IPv4 interface is required for the mapped-port test');
  const localAddresses = new Set(interfaces.map(nic => nic.address));
  const server = dgram.createSocket('udp4');
  server.on('message', (packet, remote) => {
    if (!localAddresses.has(remote.address) || packet.length < 20 ||
        packet.readUInt16BE(0) !== 1 || packet.readUInt32BE(4) !== 0x2112a442) return;
    const reply = Buffer.alloc(32);
    packet.copy(reply, 4, 4, 20);
    reply.writeUInt16BE(0x0101, 0);
    reply.writeUInt16BE(12, 2);
    reply.writeUInt16BE(0x0020, 20);
    reply.writeUInt16BE(8, 22);
    reply[25] = 1;
    reply.writeUInt16BE(49151 ^ 0x2112, 26);
    remote.address.split('.').forEach((octet, i) => { reply[28 + i] = Number(octet) ^ reply[4 + i]; });
    server.send(reply, remote.port, remote.address);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.bind(0, local.address, resolve);
  });
  return { server, url: `stun:${local.address}:${server.address().port}` };
}

async function allowOnlyMappedCandidate(client, { prefix, stunUrl, address } = {}) {
  await client.page.addInitScript(({ prefix, stunUrl, address }) => {
    const NativeConnection = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativeConnection {
      constructor(configuration) {
        super({ ...configuration, iceServers: stunUrl ? [{ urls: stunUrl }] : [] });
        window.testPortConnection = this;
      }
    };
    window.testMappedCandidates = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (frame) {
      if (typeof frame !== 'string') throw new Error('Unexpected binary relay frame in a direct transfer');
      const msg = JSON.parse(frame);
      if (msg.t === 'signal') {
        if (msg.data.kind === 'ice') {
          const fields = msg.data.candidate.candidate.split(/\s+/);
          if (!prefix || !fields[0].startsWith(prefix)) return;
          window.testMappedCandidates.push({ address: fields[4], port: Number(fields[5]) });
          if (address) {
            // Make the simulated external address reachable from this process.
            fields[4] = address;
            msg.data.candidate.candidate = fields.join(' ');
            frame = JSON.stringify(msg);
          }
        } else if (msg.data.sdp) {
          msg.data.sdp = msg.data.sdp.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)\r?\n/gm, '');
          frame = JSON.stringify(msg);
        }
      }
      return send.call(this, frame);
    };
  }, { prefix, stunUrl, address });
  await client.page.reload();
}

async function selectedRemoteCandidate(client) {
  return client.page.evaluate(async () => {
    const stats = await window.testPortConnection.getStats();
    const transport = [...stats.values()].find(row => row.type === 'transport' && row.selectedCandidatePairId);
    const pair = stats.get(transport.selectedCandidatePairId);
    const remote = stats.get(pair.remoteCandidateId);
    return { port: remote.port, protocol: remote.protocol, state: pair.state };
  });
}
function hash(file) {
  return new Promise((resolve, reject) => {
    const digest = createHash('sha256');
    fs.createReadStream(file).on('data', (data) => digest.update(data))
      .on('end', () => resolve(digest.digest('hex'))).on('error', reject);
  });
}
async function sparseFile(file, size) {
  const handle = await fsp.open(file, 'w');
  try {
    await handle.truncate(size);
    if (size > 32) {
      await handle.write(randomBytes(32), 0, 32, 0);
      await handle.write(randomBytes(32), 0, 32, size - 32);
    }
  } finally { await handle.close(); }
}

async function startTestRouter() {
  const local = Object.values(os.networkInterfaces()).flat().find(nic => nic?.family === 'IPv4' && !nic.internal);
  assert.ok(local, 'An IPv4 interface is required for the router mapping test');
  const socket = dgram.createSocket('udp4');
  const publicAddress = '45.65.75.85';
  socket.on('message', (packet, remote) => {
    if (packet.length !== 60 || packet[0] !== 2 || packet[1] !== 1 || packet[36] !== 17 || remote.address !== local.address) return;
    const reply = Buffer.alloc(60);
    reply[0] = 2;
    reply[1] = 0x81;
    packet.copy(reply, 4, 4, 8);
    packet.copy(reply, 24, 24, 42);
    reply.writeUInt16BE(packet.readUInt16BE(40), 42);
    reply.writeUInt16BE(0xffff, 54);
    Buffer.from(publicAddress.split('.').map(Number)).copy(reply, 56);
    socket.send(reply, remote.port, remote.address);
  });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, local.address, resolve);
  });
  return { socket, address: local.address, port: socket.address().port, publicAddress };
}

async function startWorker() {
  const port = await freePort();
  worker = spawn(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev',
    '--config', 'apps/worker/wrangler.toml', '--local', '--ip', '127.0.0.1',
    '--port', String(port), '--persist-to', path.join(temp, 'worker'),
  ], { cwd: root, env: { ...process.env, CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  worker.stdout.on('data', (chunk) => { workerLog += chunk; });
  worker.stderr.on('data', (chunk) => { workerLog += chunk; });
  for (let i = 0; i < 100; i++) {
    if (worker.exitCode !== null) throw new Error(`Worker exited: ${workerLog}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return port;
    } catch { /* wait for the local worker */ }
    await delay(200);
  }
  throw new Error(`Worker startup timed out: ${workerLog}`);
}

async function startTailnetRoom() {
  const port = await freePort();
  const localOrigin = `http://127.0.0.1:${port}`;
  // A second loopback address exercises the separate private listener without Tailscale.
  const guestOrigin = `http://[::1]:${port}`;
  tailnetServer = spawn(process.execPath, [path.join(root, 'apps/server/dist/index.mjs')], {
    cwd: root,
    env: { ...process.env, PORT: String(port), LUMEN_TAILNET_HOST: '::1', LUMEN_DATA: path.join(temp, 'tailnet') },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 50; i++) {
    if (tailnetServer.exitCode !== null) break;
    try {
      const response = await fetch(`${localOrigin}/api/info`);
      if (response.ok && (await response.json()).urls[0] === guestOrigin) return [localOrigin, guestOrigin];
    } catch { /* wait for the local room */ }
    await delay(100);
  }
  throw new Error('Tailnet test server failed to start');
}

async function startProxy(workerPort) {
  proxy = http.createServer((req, res) => {
    proxyCount++;
    const requestUrl = new URL(req.url || '/', 'http://localhost');
    const requestPath = requestUrl.pathname + requestUrl.search;
    if (req.method === 'POST' && requestPath.startsWith('/api/upload')) uploadCount++;
    if (requestPath === '/api/file/truncated123') {
      res.writeHead(200, { 'content-length': '100', 'content-type': 'application/octet-stream' });
      res.end(Buffer.from('incomplete'));
      return;
    }
    const upstream = http.request({
      hostname: '127.0.0.1', port: workerPort, method: req.method, path: requestPath,
      headers: { ...req.headers, host: `127.0.0.1:${workerPort}` },
    }, (response) => {
      const begin = () => {
        res.writeHead(response.statusCode || 500, response.headers);
        if (!requestPath.startsWith('/api/file/')) { response.pipe(res); return; }
        response.on('data', (chunk) => {
          response.pause();
          res.write(chunk);
          setTimeout(() => response.resume(), 25);
        });
        response.on('end', () => res.end());
        response.on('error', () => res.destroy());
      };
      if (req.method === 'POST' && requestPath.startsWith('/api/upload')) setTimeout(begin, 400);
      else begin();
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  proxy.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  proxy.on('connect', (req, socket, head) => {
    proxyCount++;
    if (req.url !== `cloud.lumen.test:${workerPort}`) { socket.destroy(); return; }
    const upstream = net.connect(workerPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  proxy.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(workerPort, '127.0.0.1', () => {
      const headers = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headers.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  return listen(proxy);
}

async function launch(name, origin, profile = path.join(temp, `profile-${name}`), router) {
  await fsp.mkdir(profile, { recursive: true });
  try {
    await fsp.writeFile(path.join(profile, 'connection.json'), JSON.stringify({ autoMapPorts: false }), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const app = await electron.launch({
    executablePath: process.env.LUMEN_TEST_ELECTRON || require('electron'),
    args: [path.join(root, 'scripts/transfer-test-app.cjs'), '--dev', '--no-sandbox'],
    env: {
      ...process.env,
      LUMEN_TEST_PROFILE: profile,
      LUMEN_URL: origin,
      LUMEN_TEST_ROUTER: router ? JSON.stringify({ address: router.address, port: router.port }) : '',
    },
    timeout: 30000,
  });
  const client = { app, page: await app.firstWindow(), profile, name, logs: [] };
  client.page.on('pageerror', (err) => client.logs.push(`page: ${err.message}`));
  client.page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') client.logs.push(`${msg.type()}: ${msg.text()}`);
  });
  apps.push(client);
  return client;
}
async function join(client, room, name) {
  const settings = client.page.locator('details.proxy-settings');
  if (!await settings.evaluate((element) => element.open)) await settings.locator('summary').click();
  await client.page.getByLabel('代理方式').selectOption('custom');
  await client.page.getByLabel('代理地址').fill(proxyAddress);
  await client.page.getByLabel('你的昵称').fill(name);
  await client.page.locator('input[placeholder="6 位房间号"]').fill(room);
  await client.page.getByRole('button', { name: '进入房间' }).click();
  await client.page.getByRole('button', { name: '当前云端，切换连接方式' }).waitFor({ timeout: 30000 });
}
async function chooseFile(client, file) {
  await client.page.locator('input[type=file]').first().setInputFiles(file);
}
async function saveAs(client, name, destination) {
  await client.app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  }, destination);
  await client.page.getByRole('button', { name: `保存 ${name}` }).click();
  await client.page.locator('.filecard').filter({ hasText: name }).locator('.filecard-saved').waitFor({ timeout: 60000 });
}

async function exportLog(client, filename) {
  const destination = path.join(temp, filename);
  await client.app.evaluate(async ({ Menu, BrowserWindow, dialog }, file) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('export-connection-log');
    if (!item) throw new Error('Missing diagnostics menu');
    const original = dialog.showSaveDialog;
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    try { await item.click(item, BrowserWindow.getFocusedWindow(), {}); }
    finally { dialog.showSaveDialog = original; }
  }, destination);
  for (let i = 0; i < 50 && !fs.existsSync(destination); i++) await delay(100);
  const raw = await fsp.readFile(destination, 'utf8');
  assert.doesNotMatch(raw, /127\.0\.0\.1|\.local\b|cloud\.lumen\.test|冰山日志测试|large\.bin|live\.bin|TESTA1|LIVE01|ice-ufrag|ice-pwd|candidate:/i);
  return raw.trim().split('\n').map(line => JSON.parse(line));
}

async function partFiles(profile) {
  const dir = path.join(profile, 'incoming');
  const sessions = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const parts = [];
  for (const session of sessions) {
    if (!session.isDirectory()) continue;
    const names = await fsp.readdir(path.join(dir, session.name)).catch(() => []);
    parts.push(...names.filter((name) => name.endsWith('.part')));
  }
  return parts;
}

async function testTailnetAvailability(client) {
  const option = client.page.locator('input[name="connection"][value="tailnet"]');
  await client.page.getByRole('button', { name: '进入房间' }).waitFor();
  const network = await client.app.evaluateHandle(() => {
    const os = process.getBuiltinModule('node:os');
    const original = os.networkInterfaces;
    return {
      setAvailable(available) {
        os.networkInterfaces = () => available ? {
          tailscale0: [{ address: '100.64.0.1', family: 'IPv4', internal: false }],
        } : {};
      },
      restore() { os.networkInterfaces = original; },
    };
  });
  try {
    for (const available of [false, true, false]) {
      await network.evaluate((state, value) => state.setAvailable(value), available);
      await client.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await option.waitFor({ state: available ? 'attached' : 'detached', timeout: 5000 });
    }
  } finally {
    await network.evaluate(state => state.restore());
    await network.dispose();
  }
  console.log('✓ 返回 Lumen 窗口时刷新 Tailscale 入口');
}

async function testTailnetTransfers(file, expectedHash) {
  const origins = await startTailnetRoom();
  const clients = await Promise.all(['tailnet-host', 'tailnet-guest'].map((name, index) => launch(name, origins[index])));
  await Promise.all(clients.map(async (client) => {
    await client.page.addInitScript(() => {
      window.testRtcAttempts = 0;
      window.RTCPeerConnection = class {
        constructor() {
          window.testRtcAttempts++;
          throw new Error('WebRTC disabled for Tailnet transfer');
        }
      };
    });
    const invite = new URL(client.page.url());
    invite.searchParams.set('room', 'TAIL01');
    await client.page.goto(invite.href);
    await client.page.getByLabel('你的昵称').fill(client.name);
    assert.equal(await client.page.locator('.room-input').inputValue(), 'TAIL01');
    await client.page.getByRole('button', { name: '进入房间' }).click();
    await client.page.getByRole('button', { name: '当前Tailscale，切换连接方式' }).waitFor();
  }));
  await clients[0].page.waitForFunction(() => document.querySelector('.top-status .status-pill')?.textContent?.trim() === '2');
  for (const [sender, receiver] of [clients, [...clients].reverse()]) {
    await chooseFile(sender, file);
    const destination = path.join(temp, `${receiver.name}-saved.bin`);
    await saveAs(receiver, path.basename(file), destination);
    assert.equal(await hash(destination), expectedHash);
    assert.equal(await sender.page.evaluate(() => window.testRtcAttempts), 0);
    assert.equal(await receiver.page.evaluate(() => window.testRtcAttempts), 0);
    const savedCard = receiver.page.locator('.filecard').filter({ has: receiver.page.locator('.filecard-saved') });
    assert.match(await savedCard.innerText(), /Tailscale 传输/);
  }
  const info = await (await fetch(`${origins[0]}/api/info`)).json();
  assert.equal(info.relay.files, 0);
  console.log('✓ Tailscale 房间邀请预填、双向流式传输和落盘哈希通过，无需 WebRTC 或存储中转');
}

async function testAutomaticRouterMapping(origin, file, expectedHash) {
  const router = await startTestRouter();
  try {
    const sender = await launch('auto-mapped', origin, undefined, router);
    const receiver = await launch('auto-mapped-receiver', origin);
    await Promise.all([
      allowOnlyMappedCandidate(sender, { prefix: 'candidate:M', address: router.address }),
      allowOnlyMappedCandidate(receiver),
    ]);
    await sender.page.locator('.port-settings summary').click();
    await sender.page.getByLabel('自动请求路由器映射').check();
    await join(sender, 'ROUTER1', '自动映射端');
    await join(receiver, 'ROUTER1', '外网接收端');
    await receiver.page.getByText('P2P ×1').waitFor({ timeout: 30000 });
    const advertised = await sender.page.evaluate(() => window.testMappedCandidates);
    const selected = await selectedRemoteCandidate(receiver);
    assert.ok(advertised.some(candidate => candidate.port === selected.port && candidate.address === router.publicAddress));
    assert.equal(selected.protocol, 'udp');
    assert.equal(selected.state, 'succeeded');
    await chooseFile(sender, file);
    const saved = path.join(temp, 'auto-mapped.bin');
    await saveAs(receiver, path.basename(file), saved);
    assert.equal(await hash(saved), expectedHash);
    await Promise.all([sender.app.close(), receiver.app.close()]);
    console.log('✓ 自动请求路由器 UDP 映射，通过映射候选直传文件并校验哈希');
  } finally {
    router.socket.close();
  }
}

try {
  const workerPort = await startWorker();
  proxyAddress = `http://127.0.0.1:${await startProxy(workerPort)}`;
  const origin = `http://cloud.lumen.test:${workerPort}`;
  const large = path.join(temp, 'large.bin');
  const largeSize = 26 * 1024 * 1024 + 37;
  await sparseFile(large, largeSize);
  const expectedHash = await hash(large);
  const sender = await launch('sender', origin);
  await testTailnetAvailability(sender);
  await join(sender, 'TESTA1', '发送端');

  // Large files must never be silently sent to KV when nobody is reachable.
  await chooseFile(sender, large);
  const failed = sender.page.locator('.filecard').filter({ hasText: 'large.bin' });
  await failed.locator('.filecard-err').waitFor({ timeout: 15000 });
  assert.match(await failed.innerText(), /未上传云端/);
  assert.equal(uploadCount, 0);

  const stale = path.join(temp, 'profile-receiver', 'incoming', '2147483647-0123456789abcdef');
  const live = path.join(temp, 'profile-receiver', 'incoming', `${process.pid}-fedcba9876543210`);
  await fsp.mkdir(stale, { recursive: true });
  await fsp.mkdir(live, { recursive: true });
  await fsp.writeFile(path.join(stale, `${'a'.repeat(32)}.part`), 'stale');
  await fsp.writeFile(path.join(live, `${'b'.repeat(32)}.part`), 'active');
  const receiver = await launch('receiver', origin);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(live), true);
  if (await fsp.statfs(temp).catch(() => null)) {
    const diskError = await receiver.page.evaluate(async () => {
      try {
        const token = await window.lumenDesktop.receiveStart({ id: 'diskcheck123', size: Number.MAX_SAFE_INTEGER });
        await window.lumenDesktop.receiveDiscard(token);
        return '';
      } catch (err) { return String(err); }
    });
    assert.match(diskError, /磁盘空间不足/);
  }
  await join(receiver, 'TESTA1', '接收端');
  await sender.page.getByText('P2P ×1').waitFor({ timeout: 30000 });
  await failed.locator('.filecard-err button').click();
  await receiver.page.getByRole('button', { name: '保存 large.bin' }).waitFor({ timeout: 90000 });
  const saved = path.join(temp, 'saved-large.bin');
  await fsp.writeFile(saved, 'old content');
  await saveAs(receiver, 'large.bin', saved);
  assert.equal(await hash(saved), expectedHash);
  assert.equal(uploadCount, 0);
  console.log('✓ 大文件直连、离线失败和重新建链重试');

  // Both recipients must receive the file rather than silently dropping one.
  const third = await launch('third', origin);
  await join(third, 'TESTA1', '第三端');
  await third.page.locator('.filecard').filter({ hasText: 'large.bin' }).getByText(/直连文件不保存在云端/).waitFor({ timeout: 10000 });
  await sender.page.getByText('P2P ×2').waitFor({ timeout: 30000 });
  const multi = path.join(temp, 'multi.bin');
  await fsp.copyFile(large, multi);
  await chooseFile(sender, multi);
  await Promise.all([receiver, third].map((c) => c.page.getByRole('button', { name: '保存 multi.bin' }).waitFor({ timeout: 90000 })));
  const savedB = path.join(temp, 'multi-b.bin');
  const savedC = path.join(temp, 'multi-c.bin');
  await saveAs(receiver, 'multi.bin', savedB);
  await saveAs(third, 'multi.bin', savedC);
  assert.equal(await hash(savedB), expectedHash);
  assert.equal(await hash(savedC), expectedHash);
  assert.equal(uploadCount, 0);
  console.log('✓ 多人房间直连文件完整送达');

  const empty = path.join(temp, 'empty.bin');
  await fsp.writeFile(empty, '');
  await chooseFile(sender, empty);
  await receiver.page.getByRole('button', { name: '保存 empty.bin' }).waitFor({ timeout: 30000 });
  const savedEmpty = path.join(temp, 'saved-empty.bin');
  await saveAs(receiver, 'empty.bin', savedEmpty);
  assert.equal((await fsp.stat(savedEmpty)).size, 0);
  console.log('✓ 空文件直连与保存');

  // Disconnecting one recipient must fail visibly, clean the partial file, and allow a retry.
  const interrupted = path.join(temp, 'interrupted.bin');
  await sparseFile(interrupted, 128 * 1024 * 1024 + 11);
  await chooseFile(sender, interrupted);
  await third.page.getByRole('progressbar', { name: '接收中' }).waitFor({ timeout: 30000 });
  await third.page.getByRole('button', { name: '离开房间' }).click();
  for (let i = 0; i < 40 && (await partFiles(third.profile)).length; i++) await delay(100);
  assert.deepEqual(await partFiles(third.profile), []);
  const interruptedCard = sender.page.locator('.filecard').filter({ hasText: 'interrupted.bin' });
  await interruptedCard.locator('.filecard-err').waitFor({ timeout: 30000 });
  await sender.page.waitForFunction(() => document.querySelector('.top-status .status-pill')?.textContent?.trim() === '2', null, { timeout: 30000 });
  await sender.page.getByText('P2P ×1').waitFor({ timeout: 30000 });
  await interruptedCard.locator('.filecard-err button').click();
  await receiver.page.getByRole('button', { name: '保存 interrupted.bin' }).waitFor({ timeout: 120000 });
  const savedInterrupted = path.join(temp, 'saved-interrupted.bin');
  await saveAs(receiver, 'interrupted.bin', savedInterrupted);
  assert.equal(await hash(savedInterrupted), await hash(interrupted));
  assert.equal(uploadCount, 0);
  console.log('✓ 接收中断、临时文件清理及重试');

  // Small files can use the cloud relay; the desktop page and service have different origins.
  await sender.page.getByRole('button', { name: '离开房间' }).click();
  await join(sender, 'RELAY1', '发送端');
  const small = path.join(temp, 'relay.bin');
  await fsp.writeFile(small, randomBytes(4 * 1024 * 1024));
  await chooseFile(sender, small);
  await sender.page.getByRole('progressbar', { name: '发送中' }).waitFor({ timeout: 15000 });
  await sender.page.getByRole('button', { name: '保存 relay.bin' }).waitFor({ timeout: 60000 });
  assert.equal(uploadCount, 1);
  await receiver.page.getByRole('button', { name: '离开房间' }).click();
  await join(receiver, 'RELAY1', '接收端');
  const relaySaved = path.join(temp, 'saved-relay.bin');
  await fsp.writeFile(relaySaved, 'old content');
  await receiver.app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  }, relaySaved);

  const peer = new WebSocket(`ws://127.0.0.1:${workerPort}/ws?room=RELAY1`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('missing-file test peer timed out')), 10000);
    peer.on('error', reject);
    peer.on('open', () => peer.send(JSON.stringify({ t: 'join', room: 'RELAY1', peer: { id: 'missingpeer1', name: '测试端' } })));
    peer.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.t !== 'welcome') return;
      peer.send(JSON.stringify({ t: 'chat', kind: 'file', text: '', file: {
        id: 'missing12345', name: 'missing.bin', size: 1, mime: 'application/octet-stream',
        mode: 'relay', url: '/api/file/missing-file-123',
      } }));
      clearTimeout(timer);
      resolve();
    });
  });
  const missingCard = receiver.page.locator('.filecard').filter({ hasText: 'missing.bin' });
  await missingCard.getByRole('button', { name: '保存 missing.bin' }).click();
  await missingCard.getByText(/下载失败：.*文件不存在/).waitFor({ timeout: 15000 });
  peer.close();
  await receiver.page.getByRole('button', { name: '保存 relay.bin' }).click();
  await receiver.page.getByRole('progressbar', { name: '下载中' }).waitFor({ timeout: 15000 });
  await receiver.page.locator('.filecard').filter({ hasText: 'relay.bin' }).locator('.filecard-saved').waitFor({ timeout: 60000 });
  assert.equal(await hash(relaySaved), await hash(small));
  assert.ok(proxyCount > 0);
  console.log('✓ 中转上传进度、跨地址下载进度和文件内容');

  await receiver.app.evaluate(({ dialog }) => {
    dialog.showSaveDialog = async () => ({ canceled: true });
  });
  await receiver.page.getByRole('button', { name: '保存 relay.bin' }).click();
  await receiver.page.getByRole('button', { name: '保存 relay.bin' }).waitFor({ timeout: 10000 });
  assert.equal(await receiver.page.locator('.filecard').filter({ hasText: 'relay.bin' }).locator('.filecard-err').count(), 0);
  await receiver.app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  }, relaySaved);

  // A failed or truncated download must not overwrite an existing file.
  const error = await receiver.page.evaluate(async (url) => {
    try {
      await window.lumenDesktop.download({ id: 'trunc12345', url, name: 'bad.bin', size: 100 });
      return '';
    } catch (err) { return String(err); }
  }, `${origin}/api/file/truncated123`);
  assert.ok(error);
  assert.equal(await hash(relaySaved), await hash(small));
  assert.equal((await fsp.readdir(temp)).filter((name) => name.startsWith('.saved-relay.bin.') && name.endsWith('.part')).length, 0);
  console.log('✓ 下载中断时保留已有文件');

  // Suppress direct ICE candidates while keeping both real WebSocket connections online.
  for (const client of [sender, receiver]) {
    await client.page.getByRole('button', { name: '离开房间' }).click();
    await client.page.addInitScript(() => {
      const Connection = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Connection {
        constructor(config) {
          super({ ...config, iceTransportPolicy: 'relay' });
        }
      };
    });
    await client.page.reload();
  }
  let liveBytes = 0;
  sender.page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
    if (Buffer.isBuffer(payload)) liveBytes += payload.length;
  }));
  await join(sender, 'LIVE01', '发送端');
  await join(receiver, 'LIVE01', '接收端');
  await sender.page.waitForFunction(() => document.querySelector('.top-status .status-pill')?.textContent?.trim() === '2');
  await sender.page.locator('textarea').fill('冰山日志测试');
  await sender.page.getByRole('button', { name: '发送', exact: true }).click();
  const liveFile = path.join(temp, 'live.bin');
  await fsp.copyFile(large, liveFile);
  await chooseFile(sender, liveFile);
  const liveCard = sender.page.locator('.filecard').filter({ hasText: 'live.bin' });
  const useLive = liveCard.getByRole('button', { name: '改用实时转发' });
  await useLive.waitFor({ timeout: 30000 });
  assert.equal(liveBytes, 0, 'live transfer must wait for the sender to choose it');
  const blockedLog = await exportLog(sender, 'blocked.log');
  const unavailable = blockedLog.findLast(row => row.event === 'transfer.unavailable' && row.mode === 'p2p');
  assert.equal(unavailable.peers, 1);
  assert.equal(unavailable.reachable, 0);
  const wait = blockedLog.findLast(row => row.event === 'rtc.wait-end' && row.transfer === unavailable.transfer);
  assert.equal(wait.ok, false);
  assert.ok(blockedLog.some(row => row.event === 'rtc.stats' && row.link === wait.link && !row.selected));
  const storedBefore = uploadCount;
  await useLive.click();
  await receiver.page.getByRole('button', { name: '保存 live.bin' }).waitFor({ timeout: 90000 });
  const liveSaved = path.join(temp, 'saved-live.bin');
  await saveAs(receiver, 'live.bin', liveSaved);
  assert.equal(await hash(liveSaved), expectedHash);
  assert.ok(liveBytes >= largeSize, 'file bytes must travel over WebSocket');
  assert.equal(uploadCount, storedBefore, 'live transfer must not upload to KV');
  assert.match(await liveCard.innerText(), /实时转发/);
  await liveCard.locator('.filecard-btn.done').waitFor({ timeout: 10000 });
  console.log('✓ 直连不可用时可主动实时转发，文件完整落盘且未上传 KV');

  const [sentLog, receivedLog] = await Promise.all([exportLog(sender, 'sender.log'), exportLog(receiver, 'receiver.log')]);
  for (const log of [sentLog, receivedLog]) {
    assert.ok(log.some(row => row.event === 'app.session' && row.version && row.platform === process.platform));
    assert.ok(log.some(row => row.event === 'socket.proxy' && row.proxyMode === 'custom' && row.effectiveProxy === 'PROXY'));
    assert.ok(log.some(row => row.event === 'rtc.pair' && row.selected && row.state === 'succeeded' && row.localType));
    assert.ok(log.some(row => row.event === 'rtc.signal' && row.kind === 'ice' && row.direction === 'in' && row.scope));
  }
  const offer = sentLog.find(row => row.event === 'rtc.signal' && row.link === wait.link && row.kind === 'offer');
  assert.ok(offer.descriptionId);
  assert.ok(receivedLog.some(row => row.event === 'rtc.signal' && row.kind === 'offer' && row.direction !== offer.direction && row.descriptionId === offer.descriptionId));
  const sent = sentLog.find(row => row.event === 'transfer.complete' && row.transfer === unavailable.transfer && row.mode === 'live');
  assert.equal(sent.ackBytes, largeSize);
  assert.ok(receivedLog.some(row => row.event === 'transfer.complete' && row.transfer === sent.transfer && row.attempt === sent.attempt && row.writtenBytes === largeSize));
  await receiver.app.close();
  const reopened = await launch('reopened', origin, receiver.profile);
  const previous = await exportLog(reopened, 'after-restart.log');
  assert.ok(previous.some(row => row.event === 'transfer.complete' && row.attempt === sent.attempt));
  console.log('✓ 两端诊断日志可关联直连、失败协商与实时转发，重启后仍可导出');

  await sender.app.close();
  const stun = await startTestStun();
  try {
    await Promise.all([third, reopened].map(client => allowOnlyMappedCandidate(client, { prefix: 'candidate:F', stunUrl: stun.url })));
    await third.page.locator('.port-settings summary').click();
    const portInput = third.page.getByLabel('已转发的 UDP 端口');
    await portInput.fill('900-800');
    await third.page.getByRole('button', { name: '进入房间' }).click();
    await third.page.getByText(/请输入 1024 到 65535/).waitFor({ timeout: 5000 });
    await portInput.fill('48200-48215');
    const beforeUpload = uploadCount;
    await join(third, 'MAPPED1', '端口映射端');
    await join(reopened, 'MAPPED1', '外网端');
    await third.page.getByText('P2P ×1').waitFor({ timeout: 30000 });
    await chooseFile(third, large);
    const saved = path.join(temp, 'mapped-file.bin');
    await reopened.page.getByRole('button', { name: '保存 large.bin' }).waitFor({ timeout: 90000 });
    await saveAs(reopened, 'large.bin', saved);
    assert.equal(await hash(saved), expectedHash);
    assert.equal(uploadCount, beforeUpload);
    assert.ok(await third.page.evaluate(() => window.testMappedCandidates.length > 0));
    assert.equal(await reopened.page.evaluate(() => window.testMappedCandidates.length), 0);
    const remote = await selectedRemoteCandidate(reopened);
    assert.equal(remote.protocol, 'udp');
    assert.equal(remote.state, 'succeeded');
    assert.ok(remote.port >= 48200 && remote.port <= 48215);
    console.log('✓ 仅通过显式转发的 UDP 端口建链，大文件直传后哈希一致');
  } finally {
    stun.server.close();
  }
  await Promise.all([third.app.close(), reopened.app.close()]);
  await testAutomaticRouterMapping(origin, large, expectedHash);
  await testTailnetTransfers(large, expectedHash);
} catch (err) {
  console.error(err);
  for (const client of apps) {
    const cards = await client.page.locator('.filecard').allTextContents().catch(() => []);
    console.error(`${client.name}:`, cards, client.logs.slice(-10));
  }
  if (workerLog) console.error(workerLog.slice(-5000));
  process.exitCode = 1;
} finally {
  for (const client of apps.reverse()) await client.app.close().catch(() => {});
  if (tailnetServer && tailnetServer.exitCode === null) {
    const exited = new Promise((resolve) => tailnetServer.once('exit', resolve));
    tailnetServer.kill('SIGTERM');
    await Promise.race([exited, delay(5000)]);
  }
  for (const socket of sockets) socket.destroy();
  if (proxy) await new Promise((resolve) => proxy.close(resolve));
  if (worker && worker.exitCode === null) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(worker.pid), '/t', '/f'], { stdio: 'ignore' });
    } else {
      const exited = new Promise((resolve) => worker.once('exit', resolve));
      worker.kill('SIGTERM');
      await Promise.race([exited, delay(5000)]);
    }
    worker.stdout?.destroy();
    worker.stderr?.destroy();
  }
  await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
}
