// A real browser runs the built SendShuttle app. The Node driver represents the native
// peer in the room, forwarding signaling and metadata only, never file chunks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { root, startRoom, launchBrowser } from './native-room.mjs';

const executable = 'p2p_webrtc_probe' + (process.platform === 'win32' ? '.exe' : '');
const probe = process.env.NATIVEP2P_WEBRTC_PROBE || ['build-desktop', 'build-rtc']
  .map(build => path.resolve(root, '../native-p2p', build, 'bin', executable)).find(existsSync);
assert.ok(probe && existsSync(probe), '请先构建 p2p_webrtc_probe 或设置 NATIVEP2P_WEBRTC_PROBE');

async function roundTrip(browser, url, nativeOffers, size) {
  const room = nativeOffers ? 'RTC001' : 'RTC002';
  // RtcManager elects the lexicographically smaller peer as offerer.
  const peer = { id: nativeOffers ? 'anative01' : 'znative02', name: 'NativeP2P' };
  const page = await browser.newPage();
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws?room=' + room);
  // Firefox may exclude loopback candidates even for a localhost origin.
  const args = browser.browserType().name() === 'firefox' ? ['--local-interfaces'] : [];
  const child = spawn(probe, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const exited = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const joined = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const verified = Promise.withResolvers();
  const failure = Promise.withResolvers();
  let closing = false;
  const fail = reason => { if (!closing) failure.reject(new Error(reason)); };
  let stage = '原生端入房';
  const start = Date.now();
  const timer = setTimeout(() => fail(`${stage}超时，${nativeOffers ? '原生端' : '浏览器'}发起，${size} 字节`), 30000);
  const send = msg => ws.send(JSON.stringify(msg));
  child.on('error', err => fail(err.message));
  child.stdin.on('error', err => fail(err.message));
  child.on('exit', code => fail(`原生测试进程提前退出 (${code})`));
  ws.onopen = () => send({ t: 'join', room, peer });
  ws.onerror = () => fail('房间 WebSocket 连接失败');
  ws.onclose = () => fail('房间连接提前关闭');
  ws.onmessage = ({ data }) => {
    if (typeof data !== 'string') return fail('文件意外经过 WebSocket 转发');
    const msg = JSON.parse(data);
    if (msg.t === 'welcome') joined.resolve();
    if (msg.t === 'error') fail(msg.code);
    if (msg.t === 'signal' && msg.from === 'browser01')
      child.stdin.write(JSON.stringify(msg.data) + '\n');
  };
  lines.on('line', line => {
    const msg = JSON.parse(line);
    switch (msg.kind) {
      case 'offer': case 'answer':
        if (msg.kind !== (nativeOffers ? 'offer' : 'answer')) return fail('协商角色与期望不符');
        send({ t: 'signal', to: 'browser01', data: msg });
        break;
      case 'ice':
        send({ t: 'signal', to: 'browser01', data: msg });
        break;
      case 'announce': send({ t: 'chat', kind: 'file', text: '', file: msg.file }); break;
      case 'open': opened.resolve(); break;
      case 'verified': verified.resolve(msg.bytes); break;
      default: fail(`原生端报告错误 (${msg.stage})`);
    }
  });
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/upload') fail('文件意外进入暂存路径');
  });

  async function exercise() {
    await joined.promise;
    stage = '浏览器入房';
    await page.addInitScript(() => {
      localStorage.setItem('lumen.peerId', 'browser01');
      // Keep this loopback test independent of public STUN services.
      window.RTCPeerConnection = class extends RTCPeerConnection {
        constructor(config) { super({ ...config, iceServers: [] }); }
      };
    });
    await page.goto(url + '/?room=' + room);
    assert.ok(await page.evaluate(() => typeof RTCPeerConnection === 'function'),
      '此浏览器构建未提供 RTCPeerConnection，无法进行 WebRTC 互通测试');
    await page.fill('input[placeholder*="MacBook"]', '浏览器');
    await page.click('button[type="submit"]');
    stage = '打开 DataChannel';
    await opened.promise;
    stage = '浏览器发送文件';
    const payload = randomBytes(size);
    await page.locator('input[type="file"][multiple]').setInputFiles({
      name: 'browser.bin', mimeType: 'application/octet-stream', buffer: payload,
    });
    await page.locator('.attach-send').click();
    stage = '原生端接收并确认';
    assert.equal(await verified.promise, size);
    stage = '浏览器接收回传文件';
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('.filecard a[download="native-echo.bin"]').click(),
    ]);
    assert.ok((await readFile(await download.path())).equals(payload), '文件往返后内容不一致');
  }

  try {
    await Promise.race([exercise(), failure.promise]);
  } finally {
    closing = true;
    clearTimeout(timer);
    lines.close();
    ws.close();
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 3000);
    await page.close();
    await exited;
    clearTimeout(kill);
  }
  assert.equal(child.exitCode, 0, '原生测试进程退出异常');
  console.log(`✓ ${nativeOffers ? '原生端' : '浏览器'}发起协商，${size} 字节双向互传一致，${Date.now() - start} ms`);
}

const data = await mkdtemp(path.join(tmpdir(), 'lumen-native-rtc-'));
const { server, url } = await startRoom(data);
let browser;
try {
  browser = await launchBrowser();
  console.log(process.env.LUMEN_BROWSER || 'chrome', browser.version());
  await roundTrip(browser, url, false, 1024 * 1024 + 137);
  await roundTrip(browser, url, true, 2 * 1024 * 1024);
  await roundTrip(browser, url, true, 0);
  assert.deepEqual(await readdir(path.join(data, 'files')), []);
} finally {
  await browser?.close();
  server.kill();
  if (server.exitCode === null && server.signalCode === null) await once(server, 'exit');
  await rmdir(path.join(data, 'files'));
  await rmdir(data);
}
