// Two real native transports controlled by the built web UI, plus one ordinary
// browser. The adapter replaces Tauri's picker/event IPC only. No SDP, QUIC
// frame, safety code or file contents are printed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, createReadStream } from 'node:fs';
import { link, mkdtemp, mkdir, readdir, rm, writeFile, open } from 'node:fs/promises';
import { tmpdir, networkInterfaces } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { root, testBrowser, launchBrowser, startRoom } from './native-room.mjs';
import { checkRoomProtocol } from './room-protocol.mjs';

const fixture = process.env.LUMEN_ROOM_PEER || path.join(root,
  'apps/desktop/native-transport/target/debug/examples/room_peer' + (process.platform === 'win32' ? '.exe' : ''));
assert.ok(existsSync(fixture), '请先构建 native-transport 的 room_peer 示例');
const temp = await mkdtemp(path.join(tmpdir(), 'lumen-native-'));
const errors = [];
const hosts = [];
const room = 'P2P123';
const large = process.argv.includes('--large');
const testTurn = process.argv.includes('--turn');
const turnOnly = process.argv.includes('--turn-only');
const meshOnly = process.argv.includes('--mesh-only');
const akkioOnly = process.argv.includes('--akkio-only');
const encryptedOnly = process.argv.includes('--encrypted-only');
const testMesh = meshOnly || process.argv.includes('--mesh');
if (testMesh || akkioOnly || encryptedOnly) assert.ok(process.env.SENDSHUTTLE_TEST_MESH, '测试组网需要 SENDSHUTTLE_TEST_MESH 指向当前构建的程序');

async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function desktop(page, folder, sources, bind) {
  await mkdir(folder);
  const child = spawn(fixture, [folder, ...sources], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    env: { ...process.env, LUMEN_TEST_BIND: bind ?? process.env.LUMEN_TEST_BIND ??
      (testBrowser === 'firefox' ? '' : '127.0.0.1') },
  });
  const lines = createInterface({ input: child.stdout });
  const ready = Promise.withResolvers();
  const pending = new Map();
  const engines = new Map();
  const received = [];
  const sent = [];
  let request = 0;
  let closing = false;
  let delivery = Promise.resolve();
  let failQuicSend = false;
  const exited = new Promise(resolve => child.once('close', code => {
    if (!closing) {
      const error = new Error('Rust host exited ' + code);
      errors.push(error);
      ready.reject(error);
      for (const p of pending.values()) p.reject(error);
    }
    resolve(code);
  }));
  child.on('error', e => ready.reject(e));
  lines.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.files) return ready.resolve(msg.files);
    if (msg.ack) {
      const p = pending.get(msg.ack);
      pending.delete(msg.ack);
      return msg.error ? p.reject(new Error(msg.error)) : p.resolve();
    }
    const event = msg.event;
    if (closing) return;
    if (event.kind === 'pair' && event.trustedName) host.trustedConnections++;
    const engine = engines.get(event.session);
    if (event.kind === 'received') {
      received.push({ id: event.meta.id, engine, session: event.session, file: path.join(folder, 'ready-' + event.token) });
    }
    if (event.kind === 'sent') sent.push({ id: event.id, engine });
    delivery = delivery.then(() => page.evaluate(e => window.dispatchNative(e), event)).catch(e => {
      if (!closing) errors.push(e);
    });
  });
  const host = {
    received, sent, folder, pid: child.pid, trustedConnections: 0, pauseOnSend: false,
    breakNextQuicSend() { failQuicSend = true; },
    async stop() {
      closing = true;
      lines.close();
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      const result = await exited;
      clearTimeout(timer);
      if (result !== 0) errors.push(new Error('Rust host did not exit cleanly'));
    },
  };
  hosts.push(host);
  const post = action => {
    const p = Promise.withResolvers();
    pending.set(++request, p);
    child.stdin.write(JSON.stringify({ request, action }) + '\n');
    return p.promise;
  };
  await page.exposeFunction('nativeCommand', action => {
    if (action.op === 'open') engines.set(action.session, action.turn ? 'turn' : action.engine);
    if (action.op === 'send' && engines.get(action.session) === 'quic' && failQuicSend) {
      failQuicSend = false;
      throw new Error('injected disconnect before file send');
    }
    const sent = post(action);
    if (action.op !== 'send' || !host.pauseOnSend) return sent;
    // 两条命令按顺序写入同一管道，避免等待浏览器收到回执时本地中继已经传完。
    const paused = post({ op: 'pause', id: action.meta.id, session: action.session, paused: true });
    return Promise.all([sent, paused]).then(([result]) => result);
  });
  return { host, files: await ready.promise };
}

async function join(browser, url, id, sources, options = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(25000);
  page.on('pageerror', error => errors.push(error));
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/upload') errors.push(new Error('unexpected upload'));
  });
  const native = sources ? await desktop(page, path.join(temp, id), sources, options.bind) : null;
  await page.addInitScript(({ url, id, files, options }) => {
    localStorage.setItem(files ? 'lumen.peerId@' + url : 'lumen.peerId', id);
    const BrowserRtc = window.RTCPeerConnection;
    // A native-only WebView can lack the browser RTC implementation.
    if (BrowserRtc) {
      window.RTCPeerConnection = class extends BrowserRtc {
        constructor(config) {
          const local = options.stun ? [{ urls: options.stun }] : [];
          super({ ...config, iceServers: config.iceTransportPolicy === 'relay' ? config.iceServers : local });
        }
      };
    }
    if (options.noRtc) window.RTCPeerConnection = undefined;
    const send = WebSocket.prototype.send;
    window.announced = [];
    window.wire = [];
    window.meshOffers = [];
    window.liveFrames = 0;
    window.turnScopes = [];
    WebSocket.prototype.send = function (data) {
      if (typeof data !== 'string') window.liveFrames++;
      else {
        const msg = JSON.parse(data);
        if (msg.t === 'join') window.roomSocket = this;
        if (options.legacyRoom && msg.t === 'join') {
          delete msg.peer.nativeFiles;
          data = JSON.stringify(msg);
        }
        if (options.legacyLimit && msg.t === 'join') {
          delete msg.peer.receiveLimit;
          data = JSON.stringify(msg);
        }
        if (msg.t === 'chat' && msg.file) window.announced.push(msg.file);
        if (msg.t === 'signal') window.wire.push(msg.data.kind);
        if (msg.t === 'signal' && msg.data.kind === 'native-file' && msg.data.v === 2) {
          if (msg.data.op === 'open') window.meshOffers.push(msg.data.engine);
          if (msg.data.data?.kind === 'tunnel') window.leakedMesh = true;
          if (/networkSecret|tailscaled\.state|authKey|privateKey|login\.tailscale\.com/.test(data)) window.leakedMesh = true;
        }
        if (options.dropDirect && msg.t === 'signal' && msg.data.kind === 'ice') return;
        if (msg.t === 'signal' && msg.data.kind === 'turn' && /"credential"|"username"|"urls"/.test(data)) window.leakedTurn = true;
        if (msg.t === 'signal' && msg.data.kind === 'turn' && msg.data.data?.kind === 'ice') {
          const fields = msg.data.data.candidate.candidate.split(/\s+/);
          const addr = fields[4] || '';
          window.turnScopes.push([fields[7],addr.endsWith('.local') ? 'mdns' : addr.startsWith('127.') ? 'loopback' : 'interface']);
        }
        if (window.dropQuicRequest && msg.t === 'signal' && msg.data.kind === 'native-file' && msg.data.op === 'request') {
          window.dropQuicRequest = false;
          return;
        }
      }
      send.call(this, data);
    };
    if (!files) return;
    const connection = { mode: 'cloud', cloudUrl: url, localOrigin: url, proxyMode: 'system',
      nativeTransport: true, nativeRtc: true, nativeQuic: true, ...options };
    window.nativeDiagnostics = [];
    window.saves = [];
    window.lumenDesktop = {
      isDesktop: true, platform: 'windows', connection,
      receiveStart: async () => { throw new Error('Expected a native receiver'); },
      receiveDiscard: async () => {},
      receiveSave: async (id, token, name, mode) => {
        const first = !window.saves.some(s => s.id === id);
        window.saves.push({ id, token, name, mode });
        if (first && name === 'retry.bin') throw '目标目录没有写入权限';
        return { cancelled: false, path: 'test-output/' + name };
      },
      setConnection: async settings => ({ ...connection, ...settings }),
      recordDiagnostic: (name, fields) => window.nativeDiagnostics.push({ name, ...fields }),
      transport: {
        room: async () => {},
        command: action => window.nativeCommand(action),
        listen: async cb => { window.dispatchNative = cb; return () => {}; },
        listenFiles: async cb => { window.dropNative = cb; return () => {}; },
        pick: async () => [files.shift()],
      },
    };
  }, { url, id, files: native?.files, options });
  await page.goto(url + '/?room=' + (options.room || room));
  await page.fill('input[placeholder*="MacBook"]', id);
  await page.click('button[type="submit"]');
  await page.waitForSelector('.composer-input');
  return { page, host: native?.host };
}

async function choose(page) {
  await page.getByRole('button', { name: '发送文件', exact: true }).click();
  await page.locator('.attach-send').click();
}

async function pair(a, b, agree, remember = false) {
  const prompt = page => page.getByRole('dialog', { name: '核对安全码' });
  await Promise.all([prompt(a).waitFor(), prompt(b).waitFor()]);
  const [left, right] = await Promise.all([a.locator('.pair-sas').textContent(), b.locator('.pair-sas').textContent()]);
  assert.ok(/^\d{6}$/.test(left) && left === right, '安全码不一致');
  if (remember) await Promise.all([a,b].map(page => prompt(page).getByRole('checkbox', { name: '本次运行期间信任此设备' }).check()));
  if (agree) await Promise.all([a,b].map(page => prompt(page).getByText('安全码一致').click()));
  else await prompt(b).getByRole('button', { name: '拒绝' }).click();
  await Promise.all([prompt(a).waitFor({ state: 'hidden' }), prompt(b).waitFor({ state: 'hidden' })]);
}

async function fileCard(page, name, state = 'done', timeout = 30000) {
  const card = page.locator('.filecard.' + state).filter({ hasText: name });
  await card.waitFor({ timeout });
  assert.equal(await page.locator('.filecard').filter({hasText:name}).count(), 1, '文件卡片重复');
  return card;
}

async function pauseResume(page, targets, name) {
  const toggle = action => page.getByRole('button', { name: action + '传输 ' + name, exact: true });
  await toggle('暂停').click();
  await Promise.all(targets.map(p => p.locator('.filecard.active').filter({ hasText: name })
    .filter({ hasText: '对方已暂停' }).waitFor()));
  await toggle('继续').click();
}

async function verifyNative(host, source, id, engine) {
  const matches = host.received.filter(r => r.id === id);
  assert.equal(matches.length, 1, '原生接收次数不符');
  assert.equal(matches[0].engine, engine);
  assert.equal(await digest(matches[0].file), await digest(source));
}

async function verifyBrowser(page, source) {
  const card = await fileCard(page, path.basename(source));
  const [download] = await Promise.all([page.waitForEvent('download'),card.locator('a[download]').click()]);
  assert.equal(await digest(await download.path()),await digest(source));
}

async function checkTurn(browser, url) {
  const iceServer = process.env.NATIVEP2P_ICE_SERVER || path.join(root,
    '../native-p2p/build-desktop/bin/p2p_ice_server' + (process.platform === 'win32' ? '.exe' : ''));
  const password = randomBytes(18).toString('hex');
  // Chromium may only advertise a local interface. The relay must be able
  // to reach that interface. Never bind to a wildcard or a remote address.
  const local = Object.values(networkInterfaces()).flat().filter(i => i.family === 'IPv4');
  const lan = local.find(i => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address));
  const bind = process.env.SENDSHUTTLE_TEST_TURN_BIND || process.env.LUMEN_TEST_TURN_BIND || lan?.address || '127.0.0.1';
  assert.ok(local.some(i => i.address === bind));
  const relay = spawn(iceServer, ['--bind', bind, '--external', bind, '--port','0','--seconds','120'], {
    env: { ...process.env, P2P_TURN_USER: 'test', P2P_TURN_PASS: password }, windowsHide: true,
    stdio: ['ignore','pipe','inherit'],
  });
  try {
    const [line] = await Promise.race([
      once(createInterface({ input: relay.stdout }), 'line'),
      once(relay, 'exit').then(() => { throw new Error('本地 TURN 服务启动失败'); }),
    ]);
    const { port } = JSON.parse(line);
    const file = path.join(temp, 'turn-only.bin');
    const cancelled = path.join(temp, 'turn-cancel.bin');
    await writeFile(file, randomBytes(2 * 1024 * 1024 + 333));
    await link(file, cancelled);
    const options = { room: 'TURN94', noRtc: true, dropDirect: true, nativeQuic: false };
    process.env.LUMEN_TEST_BIND = bind;
    const left = await join(browser, url, 'turnleft1', [file, cancelled], options);
    const right = await join(browser, url, 'turnright2', [], options);
    // Use the fixture's STUN endpoint in place of the app's public STUN servers.
    // A host-only browser may advertise just an mDNS name that CI cannot resolve.
    const web = await join(browser, url, 'turnweb03', null, {
      room: options.room, dropDirect: true, stun: `stun:${bind}:${port}`,
    });
    pages.push(left.page, right.page, web.page);
    await left.page.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('3 人'));
    await choose(left.page);
    await choose(left.page);
    const startTurn = async (name, announced) => {
      const failed = await fileCard(left.page, name, 'failed', 40000);
      assert.equal(await left.page.evaluate(() => window.announced.length), announced);
      await failed.getByText('其他发送方式', { exact: true }).click();
      await failed.getByText('使用 TURN 中继', { exact: true }).click();
      const panel = left.page.getByRole('dialog', { name: '使用 TURN 中继' });
      const inputs = panel.locator('input.input');
      await inputs.nth(0).fill(`turn:${bind}:${port}?transport=udp`);
      await inputs.nth(1).fill('test');
      await inputs.nth(2).fill(password);
      await panel.locator('button[type=submit]').click();
    };
    await startTurn('turn-only.bin', 0);
    await Promise.all([left.page, right.page, web.page].map(page => fileCard(page, 'turn-only.bin')));
    const [sent] = await left.page.evaluate(() => window.announced);
    assert.equal(sent.mode, 'turn');
    assert.deepEqual(left.host.sent.map(r => r.engine), ['turn','turn']);
    await verifyNative(right.host, file, sent.id, 'turn');
    await verifyBrowser(web.page, file);
    const logs = await left.page.evaluate(() => window.nativeDiagnostics);
    assert.equal(logs.filter(e => e.name === 'native.ice-stats' && e.candidateType === 'relay').length >= 2, true);
    assert.ok(!JSON.stringify(logs).includes(password));
    assert.ok(!await left.page.evaluate(() => window.leakedTurn));
    console.log('✓ 直连候选不可达，禁用系统 RTC 后手选本地 TURN/UDP，原生与浏览器分别确认，凭据未进入信令或诊断');

    // Hold the in-band abort behind the file. A slow TURN connection must not
    // delay cancellation on either receiver, even while the file is paused.
    left.host.pauseOnSend = true;
    await left.page.evaluate(() => {
      const transport = window.lumenDesktop.transport;
      const command = transport.command;
      const blocked = new Promise(resolve => { window.releaseAbort = resolve; });
      transport.command = async action => {
        if (action.op === 'cancel') await blocked;
        return command(action);
      };
    });
    await startTurn('turn-cancel.bin', 1);
    const receivers = [right.page, web.page];
    await Promise.all(receivers.map(async page => {
      const card = await fileCard(page, 'turn-cancel.bin', 'active');
      await card.getByRole('progressbar', { name: '对方已暂停' }).waitFor();
    }));
    left.host.pauseOnSend = false;
    const { id, size } = await left.page.evaluate(() => window.announced[1]);
    const hasPart = async () => (await readdir(path.join(temp, 'turnright2'), { recursive: true }))
      .some(name => name.endsWith(id + '-' + size + '.part'));
    assert.ok(await hasPart());
    // The other recipient knows the ID, but has no authority over this transfer.
    await web.page.evaluate(fileId => {
      window.roomSocket.send(JSON.stringify({ t: 'signal', to: 'turnright2', data: { kind: 'file-cancel', fileId } }));
      window.roomSocket.send(JSON.stringify({ t: 'chat', kind: 'text', text: '第三人取消检查' }));
    }, id);
    await right.page.getByText('第三人取消检查', { exact: true }).waitFor();
    await fileCard(right.page, 'turn-cancel.bin', 'active', 3000);
    const start = Date.now();
    await left.page.getByRole('button', { name: '取消传输 turn-cancel.bin' }).click();
    try {
      await Promise.all(receivers.map(page => page.locator('.filecard.failed')
        .filter({ hasText: 'turn-cancel.bin' }).filter({ hasText: '对方已取消发送' }).waitFor({ timeout: 3000 })));
      const elapsed = Date.now() - start;
      await right.page.waitForFunction(fileId => window.nativeDiagnostics.some(e =>
        e.name === 'transfer.failed' && e.transfer === fileId && e.reason === 'cancelled'), id, { timeout: 3000 });
      assert.ok(!await hasPart());
      assert.equal(await left.page.locator('.link-chip.relay').count(), 0);
      console.log('✓ 阻塞 TURN 文件通道的取消包时，桌面和浏览器均结束接收（' + elapsed + ' ms），半成品已清理');
    } finally {
      await left.page.evaluate(() => window.releaseAbort());
    }
    assert.equal(right.host.received.length, 1);
  } finally {
    relay.kill();
    if (relay.exitCode === null && relay.signalCode === null) await once(relay, 'exit');
  }
}

const sources = ['reject.bin', '双协议.bin', 'retry.bin', 'limit.bin'].map(name => path.join(temp,name));
await writeFile(sources[0], randomBytes(256));
// Leave time to click Pause on both live paths even when loopback QUIC is fast.
await writeFile(sources[1], randomBytes((large ? 96 : 3) * 1024 * 1024 + 57));
await writeFile(sources[2], randomBytes(1024 * 1024 + 9));
const sparse = await open(sources[3], 'w');
await sparse.truncate(200 * 1024 * 1024 + 1);
await sparse.close();
const fromBrowser = path.join(temp,'from-web.bin');
await writeFile(fromBrowser,randomBytes(large ? 24 * 1024 * 1024 + 9 : 1049000));
const fallback = path.join(temp, 'before-key.bin');
await writeFile(fallback, randomBytes(65539));
const data = path.join(temp, 'server');
const worker = encryptedOnly || process.argv.includes('--worker');
async function startPreview() {
  const { createTestHarness } = await import('wrangler');
  const harness = createTestHarness({
    root, workers: [{ configPath: 'apps/worker/wrangler.preview.toml', secrets: {} }],
  });
  const { url } = await harness.listen();
  return { url: url.origin, harness };
}
const { url, server, harness } = worker ? await startPreview() : await startRoom(data);
const browser = await launchBrowser();
const pages = [];
const encryptedPages = new Set();
async function checkDirect() {
  // Existing cloud deployments can forward signals but strip the QUIC flag.
  const a = await join(browser, url, 'aanative01', sources, { legacyRoom: worker });
  const b = await join(browser, url, 'zznative02', [fallback], { legacyRoom: worker });
  const c = await join(browser, url, 'middleweb', null, { legacyLimit: large });
  pages.push(a.page,b.page,c.page);
  await a.page.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('3 人'));
  const queued = ['second.txt', 'third.txt', 'fourth.txt'];
  await a.page.locator('input[type=file][multiple]').setInputFiles(queued.map(name => ({
    name, mimeType: 'text/plain', buffer: Buffer.from(name),
  })));
  await choose(a.page);
  await pair(a.page,b.page,false);
  await Promise.all([...queued, 'reject.bin'].map(name => fileCard(a.page, name, 'failed')));
  assert.equal(await a.page.getByRole('dialog', { name: '核对安全码' }).count(), 0);
  assert.equal(await a.page.evaluate(() => window.announced.length),0);
  assert.equal(await c.page.locator('.filecard').count(),0);
  console.log('✓ 拒绝一次配对后整批停止，不重复询问、降级或发布文件卡片');

  // The higher peer ID requests the session. Drop only this first request,
  // before either party sees a key or a pairing prompt.
  await b.page.evaluate(() => { window.dropQuicRequest = true; });
  await choose(b.page);
  await Promise.all(pages.map(page => fileCard(page, 'before-key.bin')));
  const [beforeKey] = await b.page.evaluate(() => window.announced);
  assert.equal(await b.page.evaluate(() => window.dropQuicRequest), false);
  assert.deepEqual(b.host.sent.map(e => e.engine), ['rtc', 'rtc']);
  await verifyNative(a.host, fallback, beforeKey.id, 'rtc');
  await verifyBrowser(c.page, fallback);
  console.log('✓ 配对请求在密钥交换前丢失，超时后走原生 WebRTC 直连');

  await choose(a.page);
  await a.page.getByRole('dialog', { name: '核对安全码' }).waitFor();
  const late = await join(browser, url, 'latejoiner');
  await a.page.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('4 人'));
  assert.equal(await late.page.locator('.filecard').count(), 0, '后来者不应从房间历史看到已传输的文件');
  await pair(a.page,b.page,true,large);
  if (large) {
    await fileCard(b.page, '双协议.bin', 'active');
    await pauseResume(a.page, [b.page, c.page], '双协议.bin');
  }
  await Promise.all(pages.map(page => fileCard(page,'双协议.bin')));
  const [first] = await a.page.evaluate(() => window.announced);
  assert.equal(first.mode, 'p2p');
  assert.deepEqual(a.host.sent.map(e => e.engine).sort(),['quic','rtc']);
  await verifyNative(b.host,sources[1],first.id,'quic');
  await verifyBrowser(c.page,sources[1]);
  assert.equal(await late.page.locator('.filecard').count(), 0, '确认发送后加入的人不应收到文件卡片');
  await late.page.close();
  await a.page.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('3 人'));
  console.log('✓ 发送确认后加入的人看不到先前或本次的实时文件卡片');
  console.log('✓ 三人同房，一张卡片同时经 QUIC 与原生 WebRTC 送达，落盘内容一致');

  await c.page.locator('input[type=file][multiple]').setInputFiles(fromBrowser);
  await c.page.locator('.attach-send').click();
  if (large) await pauseResume(c.page, [a.page, b.page], 'from-web.bin');
  await Promise.all(pages.map(page => fileCard(page,'from-web.bin')));
  const [webFile] = await c.page.evaluate(() => window.announced);
  for (const h of hosts) await verifyNative(h,fromBrowser,webFile.id,'rtc');
  console.log('✓ 网页向两台桌面发送，两个协商方向均通过');
  if (large) console.log('✓ 双协议和浏览器发送方暂停后继续，双方接收状态、完整性和卡片去重通过');

  a.host.breakNextQuicSend();
  await choose(a.page);
  const failed = await fileCard(a.page,'retry.bin','failed');
  await failed.locator('.filecard-members').filter({ hasText: '已送达 1 / 2' }).waitFor();
  await failed.locator('.filecard-members li').filter({ hasText: 'zznative02' }).filter({ hasText: '未完成' }).waitFor();
  await verifyBrowser(c.page,sources[2]);
  await failed.getByText('重试直连', { exact:true }).click();
  if (!large) await pair(a.page,b.page,true);
  await Promise.all(pages.map(page => fileCard(page,'retry.bin')));
  for (const client of [a, b]) assert.equal(client.host.trustedConnections, large ? 1 : 0);
  const cards = await a.page.evaluate(() => window.announced);
  assert.equal(cards.length,2);
  const second = cards[1];
  assert.deepEqual(a.host.sent.filter(e => e.id===second.id).map(e => e.engine),['rtc','quic']);
  await verifyNative(b.host,sources[2],second.id,'quic');
  assert.match(await (await fileCard(a.page, 'retry.bin')).textContent(), /已送达 2 \/ 2/);
  await a.page.locator('.sidebar .network-metrics summary').filter({ hasText: '直连成功率' }).waitFor();
  console.log(large ? '✓ 双方显式信任后凭已验证的设备身份重连，仅补发未完成的成员'
    : '✓ 未勾选信任时重新核对安全码，仅补发未完成的成员');

  if (large) {
    await checkBrowserAbort(c.page, [a, b]);
    await choose(a.page);
    const failure = await fileCard(a.page,'limit.bin','failed',180000);
    assert.match(await failure.textContent(),/200 MiB/);
    await fileCard(c.page,'limit.bin','failed');
    const big = await a.page.evaluate(() => window.announced.at(-1));
    await verifyNative(b.host,sources[3],big.id,'quic');
    console.log('✓ 200 MiB + 1 字节的文件，未声明上限的旧网页拒绝，桌面端完成并核对一致');
    await checkSaveAll(b);
  }
}

async function checkBrowserAbort(page, receivers) {
  // 只放行第一段真实数据，等两个原生接收端都写入后，再只通过文件通道取消。
  await page.evaluate(() => {
    const send = RTCDataChannel.prototype.send;
    const signal = WebSocket.prototype.send;
    const sent = new Map();
    window.acked = new Set();
    window.dropped = 0;
    WebSocket.prototype.send = function (data) {
      if (typeof data === 'string' && JSON.parse(data).data?.kind === 'file-cancel') {
        window.dropped++;
        return;
      }
      return signal.call(this, data);
    };
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && JSON.parse(data).k === 'meta') {
        sent.set(this, 0);
        this.addEventListener('message', e => {
          if (typeof e.data === 'string' && JSON.parse(e.data).k === 'ack') window.acked.add(this);
        });
      } else if (typeof data !== 'string') {
        if (sent.get(this) >= 256 * 1024) return;
        sent.set(this, sent.get(this) + data.byteLength);
      }
      return send.call(this, data);
    };
    window.restoreChannel = () => {
      RTCDataChannel.prototype.send = send;
      WebSocket.prototype.send = signal;
    };
  });
  const name = 'in-band.bin';
  await page.locator('input[type=file][multiple]').setInputFiles({
    name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(2 * 1024 * 1024),
  });
  await page.locator('.attach-send').click();
  await page.waitForFunction(n => window.acked.size === n, receivers.length);
  const { id } = await page.evaluate(() => window.announced.at(-1));
  const parts = async host => (await readdir(host.folder, { recursive: true }))
    .filter(p => path.basename(p).startsWith(id + '-') && p.endsWith('.part'));
  for (const { host } of receivers) assert.equal((await parts(host)).length, 1);
  await page.getByLabel('取消传输 ' + name).click();
  for (const { host, page: receiver } of receivers) {
    await receiver.locator('.filecard.failed').filter({ hasText: name }).filter({ hasText: '对方已取消发送' }).waitFor();
    assert.deepEqual(await parts(host), []);
  }
  assert.equal(await page.evaluate(() => window.dropped), receivers.length);
  await page.evaluate(() => window.restoreChannel());
  console.log('✓ 房间取消通知丢失时，两台原生接收端仍识别浏览器中止通知并删除断点');
}

async function checkSaveAll({ page, host }) {
  const prompt = page.getByRole('dialog', { name: '离开房间前' });
  await page.locator('.sidebar').getByText('设置', { exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await settings.getByText('系统兼容模式', { exact: true }).click();
  await settings.getByText('保存并退出房间', { exact: true }).click();
  await prompt.getByText('留在房间').click();
  await settings.getByText('取消', { exact: true }).click();
  const leave = () => page.locator('.sidebar').getByText('离开房间', { exact: true }).click();
  await leave();
  assert.match(await prompt.innerText(), /4 个没保存的文件/);
  await prompt.getByText('全部保存到下载文件夹并离开').click();
  await prompt.getByText(/1 个文件未保存/).waitFor();
  assert.equal(await page.locator('.filecard-saved').count(), 3);
  const attempts = await page.evaluate(() => window.saves);
  assert.equal(attempts.length, 4);
  assert.deepEqual(attempts.map(s => s.id).sort(), host.received.map(s => s.id).sort());
  assert.ok(attempts.every(s => s.mode === 'quick' && s.token));
  await prompt.getByText('留在房间').click();
  const failed = page.locator('.filecard').filter({ hasText: '目标目录没有写入权限' });
  await failed.getByText('另存为…').waitFor();
  assert.equal(await page.locator('.filecard .filecard-btn[aria-label^="保存 "]').count(), 0);
  await leave();
  await prompt.getByText('保存到下载文件夹并离开').click();
  await page.locator('.room-input').waitFor();
  const saved = await page.evaluate(() => window.saves);
  assert.equal(saved.length, 5);
  assert.equal(saved.at(-1).name, 'retry.bin');
  console.log('✓ 更改连接与离开都保护未保存文件，批量保存失败会留下，只重试失败项');
}

async function checkPreparation() {
  const options = { room: 'PRE123' };
  const active = path.join(temp, 'active.bin');
  await link(sources[3], active);
  const a = await join(browser, url, 'prepclient01', [sources[3], sources[2], active], options);
  const b = await join(browser, url, 'prepclient02', [], options);
  const c = await join(browser, url, 'prepweb', null, options);
  pages.push(a.page, b.page, c.page);
  await a.page.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('3 人'));
  await choose(a.page);
  await pair(a.page, b.page, true);
  const file = a.page.locator('.filecard').filter({ hasText: 'limit.bin' });
  await file.getByRole('progressbar', { name: '正在检查文件' }).waitFor();
  await file.getByRole('button', { name: '暂停传输 limit.bin' }).click();
  await b.page.locator('.filecard.pending').filter({ hasText: '对方已暂停' }).waitFor();
  assert.match(await file.locator('.filecard-skip').textContent(), /prepweb.*200 MiB/);
  await choose(a.page);
  await Promise.all([a.page, b.page, c.page].map(page => fileCard(page, 'retry.bin')));
  assert.equal(await c.page.locator('.filecard').filter({ hasText: 'limit.bin' }).count(), 0);
  await verifyBrowser(c.page, sources[2]);
  console.log('✓ 预先跳过接收上限不足的网页端，仍能发给电脑，下一份小文件两端都收到');
  assert.equal(b.host.received.length, 1);
  await verifyNative(b.host, sources[2], b.host.received[0].id, 'quic');
  await file.getByRole('button', { name: '继续传输 limit.bin' }).click();
  await file.getByRole('progressbar', { name: '正在检查文件' }).waitFor();
  await file.getByRole('button', { name: '取消传输 limit.bin' }).click();
  const cancelled = name => b.page.locator('.filecard.failed').filter({ hasText: name })
    .filter({ hasText: '对方已取消发送' }).waitFor();
  await cancelled('limit.bin');
  // 首包之后由 QUIC 文件通道通知取消，不再发送排队状态。
  await choose(a.page);
  await fileCard(b.page, 'active.bin', 'active');
  await a.page.getByRole('button', { name: '取消传输 active.bin' }).click();
  await cancelled('active.bin');
  assert.equal(b.host.received.length, 1);
  assert.deepEqual(a.host.sent.map(e => e.engine).sort(), ['quic', 'rtc']);
  assert.ok(a.host.sent.every(e => e.id === b.host.received[0].id), '仅小文件能完成两条发送');
  console.log('✓ 大文件准备中可暂停，让小文件先发，准备中和接收中取消均通知收件方');

  // 在同一已配对会话模拟落盘回调排在取消之后的情况，覆盖发送和接收两种方向。
  const local = { id: 'cancelrecv01', name: 'local-cancel.bin', size: 0, mime: 'application/octet-stream', mode: 'p2p' };
  await a.page.evaluate(file => window.roomSocket.send(JSON.stringify({
    t: 'chat', kind: 'file', text: '', file, to: ['prepclient02'],
  })), local);
  await b.page.getByRole('button', { name: '取消传输 local-cancel.bin' }).click();
  const remote = await a.page.evaluate(() => window.announced.filter(file => ['limit.bin', 'active.bin'].includes(file.name)));
  assert.equal(remote.length, 2);
  // 模拟重连错过卡片，只收到配对会话的取消。用后续的聊天消息确认通知已到达。
  const session = b.host.received[0].session;
  const missed = { ...local, id: 'missedquic01', name: 'missed-quic.bin' };
  await a.page.evaluate(({ session, fileId }) => {
    window.roomSocket.send(JSON.stringify({ t: 'signal', to: 'prepclient02',
      data: { kind: 'native-file', v: 1, op: 'pending', session, fileId, state: 'cancelled' } }));
    window.roomSocket.send(JSON.stringify({ t: 'chat', kind: 'text', text: '已发出排队取消' }));
  }, { session, fileId: missed.id });
  await b.page.getByText('已发出排队取消', { exact: true }).waitFor();
  const files = [...remote, local, missed];
  const callbacks = await b.page.evaluate(({ session, files }) => {
    const result = [];
    const desktop = window.lumenDesktop;
    desktop.receiveDiscard = async token => { result.push(['discard', token]); };
    desktop.receiveReady = async token => { result.push(['ready', token]); };
    for (const meta of files) {
      window.dispatchNative({ kind: 'incoming', session, meta, offset: 0 });
      window.dispatchNative({ kind: 'received', session, meta, token: meta.id });
    }
    return result;
  }, { session, files });
  assert.deepEqual(callbacks, files.map(file => ['discard', file.id]));
  await cancelled('limit.bin');
  await cancelled('active.bin');
  await b.page.locator('.filecard.failed').filter({ hasText: local.name }).getByText('已取消', { exact: true }).waitFor();
  console.log('✓ QUIC 取消后的迟到首包和完成回调只清理临时文件，不加入待保存列表');
}

// This explicit, opt-in check contacts the public gateway with a synthetic
// 256-byte file. The normal test suite uses only local nodes.
async function checkAkkio() {
  const options = { room: 'RELAY3', meshAvailable: true, nativeMesh: 'akkio', dropDirect: true, legacyRoom: true };
  const receiver = await join(browser, url, 'aagateway1', [], options);
  const sender = await join(browser, url, 'zzgateway2', [sources[0]], options);
  pages.push(receiver.page, sender.page);
  await sender.page.waitForFunction(() => window.nativeDiagnostics.some(d => d.name === 'native.routes' && d.easytier));
  await choose(sender.page);
  await Promise.all(pages.map(p => p.getByRole('dialog').filter({hasText:'Akkio'}).waitFor()));
  assert.deepEqual(await sender.page.evaluate(() => window.announced), []);
  await pair(sender.page, receiver.page, true);
  for (const p of pages) {
    const card = await fileCard(p, 'reject.bin');
    assert.match(await card.innerText(), /Akkio 加密中转/);
    assert.ok(!await p.evaluate(() => window.leakedMesh));
  }
  await verifyNative(receiver.host, sources[0], sender.host.sent[0].id, 'akkio');
  console.log('✓ 双方主动启用 Akkio，禁用直连后公共节点转发测试文件，双方核对安全码且文件校验通过');
}

// The two clients have no common UDP address family. Neither the local
// server nor the Worker preview knows anything about the TLS stream.
async function checkEncryptedRoom() {
  const options = { room:'ROOM24', meshAvailable:true, nativeMesh:'auto', dropDirect:true, legacyRoom:true };
  const receiver = await join(browser, url, 'aaroompeer', [], { ...options, bind:'::1' });
  const sender = await join(browser, url, 'zzroompeer', [sources[1], sources[2]], { ...options, bind:'127.0.0.1' });
  const both = [sender.page, receiver.page];
  pages.push(...both);
  both.forEach(p => encryptedPages.add(p));
  await sender.page.waitForFunction(() => window.nativeDiagnostics.some(d => d.name === 'native.routes' && d.quic && d.assist));
  await choose(sender.page);
  await pair(sender.page, receiver.page, true);
  const confirmedAt = Date.now();
  await Promise.all(both.map(p => p.getByRole('dialog').filter({hasText:'同意加密转发'}).waitFor({timeout:65000})));
  console.log('✓ 无共同 UDP 地址族，确认直连后等待加密转发授权耗时 %d 毫秒', Date.now() - confirmedAt);
  assert.deepEqual(await sender.page.evaluate(() => window.announced), []);
  assert.deepEqual(await receiver.page.evaluate(() => window.meshOffers), ['easytier','room']);
  await pair(sender.page, receiver.page, false);
  const rejected = await fileCard(sender.page, '双协议.bin', 'failed');
  assert.equal(receiver.host.received.length, 0);
  assert.deepEqual(await sender.page.evaluate(() => window.announced), []);
  await rejected.getByRole('button', { name: '重试中转' }).click();
  await Promise.all(both.map(p => p.getByRole('dialog').filter({hasText:'同意加密转发'}).waitFor()));
  await pair(sender.page, receiver.page, true);
  assert.deepEqual(await receiver.page.evaluate(() => window.meshOffers), ['easytier','room','room']);
  for (const p of both) {
    const card = await fileCard(p, '双协议.bin', 'done', 140000);
    assert.match(await card.innerText(), /房间加密转发/);
    assert.ok(!await p.evaluate(() => window.leakedMesh));
  }
  await verifyNative(receiver.host, sources[1], sender.host.sent[0].id, 'room');
  for (const page of both) {
    const log = await page.evaluate(() => window.nativeDiagnostics);
    assert.ok(log.some(d => d.name === 'transfer.complete' && d.engine === 'room' && d.route === 'relay'));
    assert.ok(!log.some(d => d.name === 'native.punch' || d.assisted));
  }
  assert.ok(await sender.page.evaluate(() => window.nativeDiagnostics.some(d =>
    d.name === 'transfer.route' && d.requestedMode === 'p2p' && d.engine === 'room' && d.route === 'relay')));
  sender.host.pauseOnSend = true;
  await choose(sender.page);
  const current = await fileCard(receiver.page, 'retry.bin', 'active');
  await current.getByRole('progressbar', { name:'对方已暂停' }).waitFor();
  await sender.page.getByRole('button', { name:'取消传输 retry.bin' }).click();
  await receiver.page.locator('.filecard.failed').filter({hasText:'retry.bin'}).filter({hasText:'已取消'}).waitFor({timeout:4000});
  assert.equal(receiver.host.received.length, 1);
  console.log('✓ 双端没有可用 UDP 通道，确认加密转发后文件校验通过，暂停中取消同步送达');
}

async function checkMesh() {
  const options = { room: 'MESH23', meshAvailable: true, nativeMesh: 'auto' };
  const a = await join(browser, url, 'aaengine01', sources, { ...options, nativeMesh: 'easytier' });
  const b = await join(browser, url, 'zzengine02', [], options);
  const c = await join(browser, url, 'meshweb03', null, options);
  pages.push(a.page,b.page,c.page);
  await a.page.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('3 人'));
  await choose(a.page);
  await pair(a.page,b.page,false);
  await fileCard(a.page,'reject.bin','failed');
  assert.deepEqual(await a.page.evaluate(() => window.meshOffers), ['easytier']);
  assert.deepEqual(await a.page.evaluate(() => window.announced), []);
  assert.equal(await c.page.locator('.filecard').count(),0);
  console.log('✓ 拒绝组网配对后不切换协议，也不向其他收件人公开文件');
  await choose(a.page);
  await pair(a.page,b.page,true);
  if (large) {
    await fileCard(b.page,'双协议.bin','active');
    await pauseResume(a.page,[b.page,c.page],'双协议.bin');
  }
  await Promise.all([a.page,b.page,c.page].map(p=>fileCard(p,'双协议.bin','done',100000)));
  const [first] = await a.page.evaluate(() => window.announced);
  assert.equal(first.mode,'p2p');
  assert.deepEqual(a.host.sent.map(e=>e.engine).sort(),['easytier','rtc']);
  await verifyNative(b.host,sources[1],first.id,'easytier');
  await verifyBrowser(c.page,sources[1]);
  console.log('✓ 同一个文件分别经 EasyTier 与浏览器 WebRTC 传递，两端内容校验一致');
  a.host.pauseOnSend = true;
  await choose(a.page);
  const card = await fileCard(b.page,'retry.bin','active');
  await card.getByRole('progressbar', { name: '对方已暂停' }).waitFor();
  await a.page.getByRole('button', { name:'取消传输 retry.bin' }).click();
  await b.page.locator('.filecard.failed').filter({hasText:'retry.bin'}).filter({hasText:'已取消'}).waitFor({timeout:4000});
  assert.equal(b.host.received.length,1);
  console.log('✓ 已配对通道复用，发送方暂停中取消也会关闭接收卡片');
  // An unreachable original RTC path must activate a mutually supported
  // backup without asking either user to choose a protocol.
  const automatic = { ...options, room: 'MESH24', nativeQuic: false, dropDirect: true };
  const receiver = await join(browser, url, 'aameshauto', [], automatic);
  const sender = await join(browser, url, 'zzmeshauto', [sources[2]], automatic);
  pages.push(sender.page, receiver.page);
  await sender.page.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('2 人'));
  await choose(sender.page);
  await Promise.all([
    receiver.page.waitForFunction(() => window.meshOffers.includes('easytier'), null, { timeout: 10000 }),
    pair(sender.page,receiver.page,true),
  ]);
  await fileCard(receiver.page,'retry.bin');
  await fileCard(sender.page,'retry.bin');
  await verifyNative(receiver.host,sources[2],sender.host.sent[0].id,'easytier');
  for (const p of [a,b,receiver,sender]) assert.ok(!await p.page.evaluate(()=>window.leakedMesh));
  console.log('✓ 两端自动选择，原生 WebRTC 不可达时反向发起 EasyTier，未上传文件或网络密钥');
}

try {
  if (harness) await checkRoomProtocol(url);
  if (akkioOnly) await checkAkkio();
  if (!turnOnly && !meshOnly && !akkioOnly && !encryptedOnly) await checkDirect();
  if (large && !turnOnly && !meshOnly && !akkioOnly && !encryptedOnly) await checkPreparation();
  if (testMesh) await checkMesh();
  if ((testMesh && worker) || encryptedOnly) await checkEncryptedRoom();
  if (testTurn || turnOnly) await checkTurn(browser, url);
  for (const page of pages) {
    const frames = await page.evaluate(() => window.liveFrames);
    if (encryptedPages.has(page)) assert.ok(frames > 0);
    else assert.equal(frames,0);
    const diagnostics = await page.evaluate(() => window.nativeDiagnostics || []);
    assert.doesNotMatch(JSON.stringify(diagnostics), /fingerprint|ice-pwd|"sas"|\.bin/);
  }
  if (harness) {
    const room = harness.getWorker();
    const { FILES } = await room.getEnv();
    assert.ok((await room.listDurableObjectIds('ROOMS')).length > 0);
    assert.deepEqual((await FILES.list()).keys, []);
    console.log('✓ 本地预览 Worker 实际创建房间，文件 KV 为空');
  } else {
    assert.deepEqual(await readdir(path.join(data,'files')),[]);
  }
} catch (err) {
  for (const page of pages) {
    console.error(await page.evaluate(() => ({
      errors:[...document.querySelectorAll('.filecard-err, .toast')].map(e=>e.textContent),
      links:document.querySelector('.link-head')?.textContent,
      turnScopes:window.turnScopes,
      wire:window.wire.slice(-10),
      mesh: window.meshOffers, live: window.liveFrames,
      events:window.nativeDiagnostics?.filter(e => e.route === 'turn' || ['native.routes','native.open','native.close'].includes(e.name)).slice(-14)
        .map(e => [e.name, e.engine, e.reason, e.candidateType, e.pairs, e.checks, e.responses, e.scope].filter(x => x != null)),
    })).catch(()=>null));
  }
  throw err;
} finally {
  await Promise.all(hosts.map(h=>h.stop()));
  await browser.close();
  if (harness) {
    await harness.close();
  } else {
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await once(server,'exit');
  }
  if (path.dirname(temp) === tmpdir() && path.basename(temp).startsWith('lumen-native-')) {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
assert.deepEqual(errors, []);
