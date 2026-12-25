/**
 * 网页端到端测试：双浏览器上下文走真实聊天/传输路径。
 * 覆盖：入房互通、文本消息、按房间草稿恢复、附件确认条、文件直传送达、
 * 接收端保存下载、消息搜索高亮。桌面壳（Tauri/Electron）共用同一前端，故同时回归两壳的页面逻辑。
 */
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18993;
const BASE = `http://127.0.0.1:${PORT}`;
const failures = [];

function check(label, ok) {
  console.log(`${ok ? '✓' : '✗'} ${label}`);
  if (!ok) failures.push(label);
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-web-e2e-'));
const server = spawn(process.execPath, [path.join(root, 'apps/server/dist/index.mjs')], {
  env: {
    ...process.env,
    PORT: String(PORT),
    SENDSHUTTLE_HOST: '127.0.0.1',
    SENDSHUTTLE_DATA: dataDir,
    SENDSHUTTLE_WEB_DIST: path.join(root, 'apps/web/dist'),
  },
  stdio: 'ignore',
});

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

const chromeCandidates = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const executablePath = chromeCandidates.find((p) => fs.existsSync(p));

let browser;
try {
  if (!(await waitHealth())) throw new Error('server did not become healthy');
  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--no-proxy-server', '--host-resolver-rules=MAP guest.lumen.test 127.0.0.1'],
  });

  const mk = () => browser.newContext({ viewport: { width: 1280, height: 800 } });
  const desktop = await mk();
  await desktop.addInitScript(() => {
    window.applied = [];
    window.visits = [];
    window.roomSockets = [];
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); window.roomSockets.push(this); }
    };
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { window.copied = text; },
    } });
    window.lumenDesktop = {
      isDesktop: true,
      connection: { mode: 'cloud', cloudUrl: location.origin, proxyMode: 'system', proxyUrl: '',
        nativeTransport: true, nativeRtc: true, nativeQuic: true, meshAvailable: true, nativeMesh: 'auto' },
      transport: { tailnet: async action => {
        (window.testAccounts ??= []).push(action);
        return { authorized: action === 'login' };
      } },
      checkTailnet: async () => !!window.tailnetReady,
      setConnection: async settings => {
        window.applied.push(settings);
        return { ...window.lumenDesktop.connection, ...settings };
      },
      setRoomEndpoint: async endpoint => { window.visits.push(endpoint); },
    };
  });
  const gate = await desktop.newPage();
  await gate.goto(BASE, { waitUntil: 'networkidle' });
  const roomInput = gate.locator('.room-input');
  check('首次打开已有设备名，不要求设置网络或填写房间号', !!await gate.inputValue('input[placeholder*="MacBook"]')
    && await roomInput.inputValue() === '' && !await gate.locator('.connection-options').isVisible()
    && await gate.getByText('创建新房间').isEnabled());
  await gate.locator('.settings-entry').click();
  const settings = gate.getByRole('dialog', { name: '设置' });
  const address = settings.locator('input[type=url]');
  check('首次使用自动选路，隐藏服务器和协议细节', !await address.isVisible()
    && await settings.getByRole('button', { name: '自动选择' }).getAttribute('aria-pressed') === 'true'
    && !await settings.getByText('原生 WebRTC', { exact: true }).isVisible());
  await settings.getByText('高级网络设置').click();
  await address.fill('https://example.invalid');
  await settings.getByText('系统兼容模式').click();
  await settings.getByText('取消', { exact: true }).click();
  await gate.locator('.settings-entry').click();
  check('取消设置后不会在下一次入房时偷偷生效', await address.inputValue() === BASE
    && await settings.getByRole('button', { name: '自动选择' }).getAttribute('aria-pressed') === 'true');
  await settings.getByText('自定义直连协议').click();
  const mesh = settings.getByRole('combobox', { name: '应用内组网' });
  const ts = mesh.locator('option[value=tailscale]');
  check('内置组网默认自动，未授权时不连接 Tailscale',
    await mesh.inputValue() === 'auto' && await ts.isDisabled() && !await gate.evaluate(() => window.testAccounts));
  await settings.getByRole('button', { name:'去授权' }).click();
  await settings.getByRole('button', { name:'移除授权' }).waitFor();
  await mesh.selectOption('tailscale');
  await settings.getByRole('button', { name:'移除授权' }).click();
  await settings.getByRole('button', { name:'去授权' }).waitFor();
  check('移除授权后恢复自动选择并禁用 Tailscale 偏好',
    await mesh.inputValue() === 'auto' && await ts.isDisabled()
      && await gate.evaluate(() => window.testAccounts.join(',') === 'login,logout'));
  await settings.getByText('取消', { exact: true }).click();
  await gate.getByText('更多连接方式').click();
  await gate.locator('.connection-option').filter({ hasText: 'Tailscale' }).click();
  check('未连接时仍可找到 Tailscale 指引，禁止生成无效邀请',
    await gate.locator('.tailnet-guide').isVisible() && await gate.locator('.room-row button').isDisabled()
    && await gate.locator('button[type=submit]').isDisabled());
  await gate.evaluate(() => { window.tailnetReady = true; });
  await gate.getByText('重新检测', { exact: true }).click();
  await gate.waitForSelector('button[type=submit]:enabled');
  check('重新检测 Tailscale 就绪后可入房', await gate.locator('.room-row button').isEnabled());
  await gate.evaluate(() => { window.tailnetReady = false; window.dispatchEvent(new Event('focus')); });
  await gate.waitForSelector('button[type=submit]:disabled');
  check('窗口重新获得焦点时刷新 Tailscale 状态', await gate.locator('.room-row button').isDisabled());
  await gate.locator('.connection-option').filter({ hasText: '默认' }).click();
  await gate.locator('.room-row button').click();
  await gate.getByText('邀请链接已复制', { exact: false }).waitFor();
  const generated = await roomInput.inputValue();
  check('空房号复制自动生成有效的六位邀请，房号与页面一致', /^[A-Z0-9]{6}$/.test(generated)
    && await gate.evaluate(() => window.copied) === BASE + '/?room=' + generated);
  await roomInput.fill('https://other.invalid/?room=123456&room=ABC');
  check('拒绝含多个房号的模糊链接', await gate.locator('button[type=submit]').isDisabled());
  await roomInput.fill('');
  await gate.locator('button[type=submit]').click();
  await gate.waitForSelector('.composer-input:enabled');
  const originalCode = await gate.locator('.side-code').textContent();
  check('一次点击即可建房', /^[A-Z0-9]{6}$/.test(originalCode));
  await gate.fill('.composer-input', '只属于原来服务的草稿');
  await gate.evaluate(() => window.roomSockets.at(-1).close(4000, 'test join timeout'));
  await gate.waitForSelector('.composer-input:disabled');
  await gate.evaluate(() => window.dispatchEvent(new Event('online')));
  await gate.waitForSelector('.composer-input:enabled');
  check('网络恢复自动重入，保留草稿且没有并行的房间连接',
    await gate.inputValue('.composer-input') === '只属于原来服务的草稿'
    && await gate.evaluate(() => window.roomSockets.filter(ws => ws.readyState === WebSocket.OPEN).length) === 1);
  await gate.evaluate(() => window.roomSockets.at(-1).close(4003, 'room locked'));
  const retryUnlock = gate.getByText('解锁后重新加入');
  await retryUnlock.waitFor();
  await gate.evaluate(() => window.dispatchEvent(new Event('online')));
  check('重连遇到锁房不反复尝试，保留内容供用户处理', await retryUnlock.isVisible()
    && await gate.evaluate(() => window.roomSockets.length) === 2);
  await retryUnlock.click();
  await gate.waitForSelector('.composer-input:enabled');
  const leave = () => gate.locator('.sidebar').getByText('离开房间', { exact: true }).click();
  await leave();
  await roomInput.waitFor();
  check('最近房间需主动选择，不会误入旧房间', !await roomInput.inputValue()
    && await gate.locator('.chip-code').first().textContent() === originalCode);
  const guest = 'http://guest.lumen.test:' + PORT;
  const guestRequests = [];
  gate.on('request', r => { if (r.url().startsWith(guest)) guestRequests.push(r.url()); });
  const applied = await gate.evaluate(() => window.applied.length);
  await roomInput.fill(guest + '/?room=' + originalCode);
  await gate.locator('.visit-target').waitFor();
  check('粘贴后先显示目标地址，未确认不联网', (await gate.locator('.visit-target').textContent()).includes(guest)
    && guestRequests.length === 0);
  await gate.locator('button[type=submit]').click();
  await Promise.race([
    gate.waitForSelector('.composer-input:enabled', { timeout: 12000 }),
    gate.waitForSelector('.notice.danger', { timeout: 12000 }).then(async el => {
      throw new Error('访问本机邀请测试服务失败 ' + await el.innerText() + ', ' + guestRequests.join(' '));
    }),
  ]);
  check('桌面从完整邀请临时连接房主，隔离同名草稿，不改默认服务',
    (await gate.evaluate(() => window.visits.at(-1)))?.origin === guest
    && await gate.evaluate(() => window.applied.length) === applied
    && !await gate.inputValue('.composer-input') && guestRequests.includes(guest + '/api/info'));
  await gate.locator('.room-intro-empty .qr-box img').waitFor();
  await gate.locator('.room-intro-empty').getByText('复制邀请链接').click();
  check('单人房直接展示二维码，邀请继续指向房主的服务',
    await gate.evaluate(() => window.copied) === guest + '/?room=' + originalCode);
  await gate.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new Error('clipboard unavailable'); };
    document.execCommand = () => false;
  });
  await gate.locator('.sidebar .side-actions button').first().click();
  const inviteSheet = gate.getByRole('dialog', { name: '邀请加入房间' });
  check('复制不可用时自动展示可手动复制的完整链接',
    await inviteSheet.locator('.invite-address').inputValue() === guest + '/?room=' + originalCode);
  await inviteSheet.getByRole('button', { name: '关闭' }).click();
  await leave();
  await gate.locator('.chip').first().click();
  await gate.locator('button[type=submit]').click();
  await gate.waitForSelector('.composer-input:enabled');
  check('退出临时房间恢复原连接及草稿', (await gate.evaluate(() => window.visits.at(-1))) === null
    && await gate.inputValue('.composer-input') === '只属于原来服务的草稿');
  await desktop.close();
  const webInvite = await (await mk()).newPage();
  await webInvite.goto(BASE);
  await webInvite.fill('.room-input', guest + '/?room=abc-123');
  const website = webInvite.getByRole('link', { name: '打开邀请网站' });
  check('浏览器跨站邀请需明确打开目标网站，不自动跳转或发送内容',
    await website.getAttribute('href') === guest + '/?room=ABC123'
    && await website.getAttribute('rel') === 'noreferrer noopener' && webInvite.url() === BASE + '/');
  await webInvite.fill('.room-input', BASE + '/?room=abc-123');
  await webInvite.locator('button[type=submit]').click();
  await webInvite.waitForSelector('.composer-input:enabled');
  check('网页粘贴本站完整链接加入准确房间', await webInvite.locator('.side-code').textContent() === 'ABC123');
  await webInvite.close();
  async function enter(ctx, name, room) {
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.fill('input[placeholder*="MacBook"]', name);
    await page.fill('.room-input', room);
    await page.click('button[type="submit"]');
    await page.waitForSelector('.composer-input', { timeout: 15000 });
    return page;
  }

  const pageA = await enter(await mk(), 'E2E甲', 'E2E001');
  const pageB = await enter(await mk(), 'E2E乙', 'E2E001');
  await pageA.waitForFunction(
    () => document.querySelector('.link-head span')?.textContent?.includes('2 人'),
    null, { timeout: 15000 },
  ).catch(() => undefined);
  check('双端入房互见', (await pageA.locator('.link-head span').textContent().catch(() => ''))?.includes('2 人') ?? false);

  await pageA.locator('.sidebar').getByText('设置', { exact: true }).click();
  await pageA.locator('.settings-sheet').getByText('保存', { exact: true }).click();
  check('网页保存外观设置保持房间连接', await pageA.locator('.composer-input').isVisible());

  await pageA.fill('.composer-input', 'e2e 文本消息');
  await pageA.press('.composer-input', 'Enter');
  await pageB.waitForSelector('text=e2e 文本消息', { timeout: 10000 }).catch(() => undefined);
  check('文本消息送达', (await pageB.locator('text=e2e 文本消息').count()) > 0);

  // 草稿：B 输入未发送 -> 刷新后经入房恢复
  await pageB.fill('.composer-input', 'e2e 草稿内容');
  await pageB.waitForTimeout(300);
  await pageB.reload({ waitUntil: 'networkidle' });
  await pageB.fill('.room-input', 'E2E001');
  await pageB.click('button[type="submit"]');
  await pageB.waitForSelector('.composer-input', { timeout: 15000 });
  await pageB.waitForTimeout(500);
  check('草稿恢复', (await pageB.inputValue('.composer-input')) === 'e2e 草稿内容');
  await pageB.fill('.composer-input', '');

  // 附件确认条：选完不直发，点发送后对端收到两张卡
  await pageA.locator('input[type="file"][multiple]').setInputFiles([
    { name: 'e2e一.txt', mimeType: 'text/plain', buffer: Buffer.from('e2e one '.repeat(400)) },
    { name: 'e2e二.txt', mimeType: 'text/plain', buffer: Buffer.from('e2e two '.repeat(400)) },
  ]);
  await pageA.waitForSelector('.attach-bar');
  await pageA.waitForTimeout(400);
  check('附件确认条出现且未发出前对端无卡片', (await pageB.locator('.filecard').count()) === 0);
  await pageA.locator('.attach-send').click();
  await pageB.waitForFunction(
    () => document.querySelectorAll('.filecard').length >= 2,
    null, { timeout: 30000 },
  ).catch(() => undefined);
  check('两文件送达对端', (await pageB.locator('.filecard').count()) >= 2);

  // 接收端保存（浏览器 blob 下载）
  const downloadPromise = pageB.waitForEvent('download', { timeout: 15000 }).catch(() => null);
  await pageB.locator('.filecard a.filecard-btn, .filecard button.filecard-btn').first().click();
  const download = await downloadPromise;
  check('接收端保存下载触发', Boolean(download && (await download.suggestedFilename()).includes('e2e')));

  await pageB.locator('.sidebar').getByText('离开房间', { exact: true }).click();
  const leavePrompt = pageB.getByRole('dialog', { name: '离开房间前' });
  check('侧栏退出也检查未保存文件，只统计尚未保存的一份',
    (await leavePrompt.textContent()).includes('1 个没保存的文件'));
  await leavePrompt.getByText('留在房间').click();
  const remaining = await pageB.locator('.filecard').filter({ hasText: '已收到，待保存' }).locator('.filecard-name').textContent();
  await pageB.evaluate(async name => {
    // Real browser filesystem writes, isolated to this test origin. The picker
    // is the only replacement, so the test never touches the user's folders.
    window.outputDir = await navigator.storage.getDirectory();
    const existing = await window.outputDir.getFileHandle(name, { create: true });
    const out = await existing.createWritable();
    await out.write('keep me');
    await out.close();
    window.pickCount = 0;
    window.showDirectoryPicker = async () => {
      if (++window.pickCount === 1) throw new DOMException('cancelled', 'AbortError');
      return window.outputDir;
    };
  }, remaining);
  await pageA.locator('input[type="file"][multiple]').setInputFiles(
    { name: remaining, mimeType: 'text/plain', buffer: Buffer.from('third copy') });
  await pageA.locator('.attach-send').click();
  const batch = pageB.locator('.save-bar').getByText('选文件夹保存全部');
  await batch.click();
  check('选目录时取消仍保留两份原文件', (await pageB.locator('.save-bar').textContent()).includes('2 个文件待保存'));
  await batch.click();
  await pageB.locator('.save-bar').waitFor({ state: 'hidden' });
  check('浏览器一次选目录保存全部，不覆盖同名文件或重复保存先前下载项', await pageB.evaluate(async name => {
    const files = [];
    for await (const handle of window.outputDir.values()) files.push([handle.name, await (await handle.getFile()).text()]);
    return window.pickCount === 2 && files.length === 3 && files.some(([key, text]) => key === name && text === 'keep me')
      && files.some(([, text]) => text === 'third copy')
      && files.some(([, text]) => text === (name.includes('一') ? 'e2e one ' : 'e2e two ').repeat(400));
  }, remaining));

  // 搜索高亮
  await pageA.fill('.composer-input', '苹果香蕉苹果');
  await pageA.press('.composer-input', 'Enter');
  await pageB.waitForTimeout(600);
  await pageB.locator('button[aria-label="搜索消息"]').click();
  await pageB.fill('.search-bar input', '苹果');
  await pageB.waitForTimeout(500);
  check('搜索命中并高亮', (await pageB.locator('mark.search-hl').count()) >= 2
    && ((await pageB.locator('.search-count').textContent()) || '').includes('1/1'));

  // 没有在线对端时，小文件也不能自动进入服务端存储。
  const alone = await enter(await mk(), 'E2E单机', 'E2E002');
  let uploads = 0;
  alone.on('request', r => { if (r.url().includes('/api/upload')) uploads++; });
  await alone.locator('input[type="file"][multiple]').setInputFiles({
    name: 'manual.txt', mimeType: 'text/plain', buffer: Buffer.from('manual storage'),
  });
  await alone.locator('.attach-send').click();
  const invitation = alone.getByRole('dialog', { name: '邀请加入房间' });
  await invitation.waitFor();
  check('还没人加入时保留附件并显示邀请，不先报传输失败',
    await alone.locator('.attach-bar').isVisible() && await alone.locator('.filecard.failed').count() === 0);
  await invitation.getByRole('button', { name: '关闭' }).click();
  const store = alone.getByText('上传到服务器暂存 24 小时', { exact: true });
  await store.waitFor({ timeout: 5000 });
  check('直连不可用时不自动上传小文件', uploads === 0);
  await store.click();
  await alone.waitForSelector('.filecard.done', { timeout: 10000 });
  check('明确选择暂存后才上传', uploads === 1);

  // 系统分享、剪贴板和拖入文件都先保留在本机。等人加入也不能触发自动发送。
  const shared = await (await mk()).newPage();
  await shared.goto(BASE);
  await shared.evaluate(async () => {
    const cache = await caches.open('lumen-share-v1');
    const path = '/__lumen_share/share-test/file';
    await cache.put(path, new Response('share-content'));
    await cache.put('/__lumen_share/share-test/meta.json', new Response(JSON.stringify({
      text: '系统分享草稿', files: [{ path, name: 'shared.txt', type: 'text/plain' }],
    })));
  });
  await shared.goto(BASE + '/?share=share-test');
  await shared.getByText('检测到系统分享').waitFor();
  await shared.fill('.room-input', 'E2ESHARE');
  await shared.locator('button[type=submit]').click();
  await shared.locator('.attach-chip').waitFor();
  check('系统分享只填入草稿和确认条', await shared.inputValue('.composer-input') === '系统分享草稿'
    && await shared.locator('.filecard').count() === 0);
  await shared.locator('.attach-send').click();
  await shared.getByRole('dialog', { name: '邀请加入房间' }).waitFor();
  const shareReceiver = await enter(await mk(), '小林', 'E2ESHARE');
  await shared.locator('.attach-meta').getByText('小林', { exact: false }).waitFor();
  check('对方加入后自动收起邀请并显示收件人，确认前不发文件和分享文字',
    await shared.getByRole('dialog', { name: '邀请加入房间' }).count() === 0
    && await shareReceiver.locator('.filecard,.bubble').count() === 0);
  await shared.locator('.attach-clear').click();
  await shared.evaluate(() => {
    const dropped = new DataTransfer();
    dropped.items.add(new File(['dropped'], 'dropped.txt', { type: 'text/plain' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dropped }));
  });
  await shared.locator('.attach-chip').filter({ hasText: 'dropped.txt' }).waitFor();
  await shared.locator('.sidebar').getByText('离开房间', { exact: true }).click();
  const keep = shared.getByRole('dialog', { name: '离开房间前' });
  check('离开前提醒未发附件，选择留下保留原选择', (await keep.textContent()).includes('1 个待发送附件'));
  await keep.getByText('留在房间').click();
  await shared.locator('.attach-chip').filter({ hasText: 'dropped.txt' }).waitFor();
  check('拖入文件也可在发送前移除', await shareReceiver.locator('.filecard').count() === 0);
  await shared.locator('.attach-remove').click();
  const pasteScreenshot = () => shared.evaluate(() => {
    const transfer = new DataTransfer();
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    transfer.items.add(new File([png], 'screenshot.png', { type: 'image/png' }));
    document.querySelector('.composer-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }));
  });
  await shared.evaluate(() => {
    window.chatFrames = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (body) {
      window.roomSocket = this;
      if (typeof body === 'string' && JSON.parse(body).t === 'chat') window.chatFrames.push(JSON.parse(body));
      return send.call(this, body);
    };
  });
  await pasteScreenshot();
  await shared.locator('.attach-chip').filter({ hasText: 'screenshot.png' }).waitFor();
  check('粘贴图片不立即发出', await shared.evaluate(() => window.chatFrames.length) === 0);
  await shared.locator('.attach-send').click();
  await shareReceiver.locator('.filecard.done').filter({ hasText: 'screenshot.png' }).waitFor({ timeout: 15_000 });
  check('直传图片从接收方本地文件预览', (await shareReceiver.locator('.filecard-thumb img').getAttribute('src')).startsWith('blob:'));
  check('小图片默认直传，聊天信令不附文件内容和缩略图', await shared.evaluate(() => {
    const frame = window.chatFrames[0];
    return window.chatFrames.length === 1 && frame.file.mode === 'p2p' && !frame.file.dataUrl && !frame.file.thumb;
  }));
  await pasteScreenshot();
  await shared.getByText('作为聊天图片发送', { exact: false }).click();
  await shareReceiver.locator('.bubble.image img').waitFor();
  check('明确选择聊天图片后才内嵌', await shared.evaluate(() => window.chatFrames[1].file.mode === 'inline'));
  const oversize = path.join(dataDir, 'oversize.bin');
  fs.writeFileSync(oversize, '');
  fs.truncateSync(oversize, 200 * 1024 * 1024 + 1);
  await shared.locator('input[type=file][multiple]').setInputFiles(oversize);
  await shared.locator('.attach-limit').waitFor({ timeout: 3000 });
  check('发送前说明接收上限，保留超限文件且不尝试发送', await shared.locator('.attach-send').isDisabled()
    && (await shared.locator('.attach-limit').textContent()).includes('小林') && await shared.evaluate(() => window.chatFrames.length) === 2);
  await shared.locator('input[type=file][multiple]').setInputFiles({
    name: '小文件.txt', mimeType: 'text/plain', buffer: Buffer.from('可以先发'),
  });
  await shared.getByRole('button', { name: '先发送 1 个' }).click();
  await shareReceiver.locator('.filecard.done').filter({ hasText: '小文件.txt' }).waitFor();
  check('同批先发能接收的文件，超限文件仍留在待发送区', await shared.locator('.attach-send').isDisabled()
    && (await shared.locator('.attach-chip').textContent()).includes('oversize.bin')
    && await shared.evaluate(() => window.chatFrames.length === 3 && window.chatFrames[2].file.name === '小文件.txt'));

  // 暂扣文件通道首包，模拟房间取消通知比 WebRTC 数据先到。
  await shared.locator('.attach-clear').click();
  await shared.evaluate(() => {
    const send = RTCDataChannel.prototype.send;
    const delayed = new Set(['late.bin', 'declined.bin', 'both.bin', 'missed.bin']);
    let suppressAbort;
    RTCDataChannel.prototype.send = function (body) {
      if (typeof body === 'string') {
        const msg = JSON.parse(body);
        if (msg.k === 'meta' && (msg.name === 'next.bin' || msg.name === 'both.bin')) {
          window.replayMeta = () => send.call(this, body);
        }
        if (msg.k === 'meta' && delayed.delete(msg.name)) {
          if (msg.name !== 'declined.bin') suppressAbort = msg.id;
          window.releaseMeta = () => {
            delete window.releaseMeta;
            send.call(this, body);
          };
          return;
        }
        if (msg.k === 'abort' && msg.id === suppressAbort) return;
      }
      return send.call(this, body);
    };
  });
  const offerSmall = async name => {
    await shared.locator('input[type=file][multiple]').setInputFiles({
      name, mimeType: 'application/octet-stream', buffer: Buffer.from('direct'),
    });
    await shared.locator('.attach-send').click();
  };
  await offerSmall('late.bin');
  await shared.waitForFunction(() => !!window.releaseMeta);
  await shareReceiver.locator('.filecard.pending').filter({ hasText: 'late.bin' }).waitFor();
  await shared.getByLabel('取消传输 late.bin').click();
  const cancelled = shareReceiver.locator('.filecard.failed').filter({ hasText: 'late.bin' })
    .filter({ hasText: '对方已取消发送' });
  await cancelled.waitFor({ timeout: 3000 });
  await shared.evaluate(() => {
    // 重复通知和已完成文件的过期通知均应无效。
    for (const { file, to } of window.chatFrames.slice(-2)) {
      window.roomSocket.send(JSON.stringify({ t: 'signal', to: to[0], data: { kind: 'file-cancel', fileId: file.id } }));
    }
    window.releaseMeta();
  });
  await offerSmall('next.bin');
  await shareReceiver.locator('.filecard.done').filter({ hasText: 'next.bin' }).waitFor();
  check('直连取消先于首包生效，迟到首包不恢复任务，已收文件和后续传输不受影响',
    await cancelled.isVisible() && await shareReceiver.locator('.filecard.done').filter({ hasText: '小文件.txt' }).isVisible());

  const completed = shareReceiver.locator('.filecard.done').filter({ hasText: 'next.bin' });
  const savedUrl = await completed.locator('a[download]').getAttribute('href');
  await shared.evaluate(() => window.replayMeta());
  await offerSmall('declined.bin');
  await shared.waitForFunction(() => !!window.releaseMeta);
  const declined = shareReceiver.locator('.filecard').filter({ hasText: 'declined.bin' });
  await declined.getByLabel('取消传输 declined.bin').click();
  await declined.getByText('已取消', { exact: true }).waitFor();
  await shared.evaluate(() => window.releaseMeta());
  const rejected = shared.locator('.filecard.failed').filter({ hasText: 'declined.bin' });
  await rejected.filter({ hasText: '对方已取消接收' }).waitFor({ timeout: 5000 });
  check('接收方在首包到达前取消，迟到的数据不会生成待保存文件', (await declined.textContent()).includes('已取消')
    && !await declined.locator('a[download]').count());
  await rejected.getByRole('button', { name: '重试直连' }).click();
  await shareReceiver.locator('.filecard.done').filter({ hasText: 'declined.bin' }).waitFor({ timeout: 15000 });
  check('接收方拒绝的是本轮发送，同一文件可由发送方手动重试', await declined.count() === 1);
  check('同一文件的重复首包不会覆盖已经收完但尚未保存的文件', savedUrl?.startsWith('blob:')
    && await completed.locator('a[download]').getAttribute('href') === savedUrl);

  // 双方都取消时，接收端的本地提示优先，发送端的取消仍要阻止重复首包。
  await offerSmall('both.bin');
  await shared.waitForFunction(() => !!window.releaseMeta);
  await shareReceiver.getByLabel('取消传输 both.bin').click();
  await shared.getByLabel('取消传输 both.bin').click();
  await shared.evaluate(() => window.roomSocket.send(JSON.stringify({ t: 'chat', kind: 'text', text: '双方已取消' })));
  await shareReceiver.getByText('双方已取消', { exact: true }).waitFor();
  await shared.evaluate(() => { window.releaseMeta(); window.replayMeta(); });

  // 模拟重连时错过定向文件卡片。确认房间取消信令先送达，再放行迟到的首包。
  await shared.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (body) {
      if (typeof body === 'string' && JSON.parse(body).file?.name === 'missed.bin') return;
      return send.call(this, body);
    };
  });
  await offerSmall('missed.bin');
  await shared.waitForFunction(() => !!window.releaseMeta);
  await shared.getByLabel('取消传输 missed.bin').click();
  await shared.evaluate(() => window.roomSocket.send(JSON.stringify({ t: 'chat', kind: 'text', text: '取消通知已发出' })));
  await shareReceiver.getByText('取消通知已发出', { exact: true }).waitFor();
  await shared.evaluate(() => window.releaseMeta());
  await offerSmall('after-missed.bin');
  await shareReceiver.locator('.filecard.done').filter({ hasText: 'after-missed.bin' }).waitFor();
  check('错过文件卡片时仍记得原发送者的取消，不会卡在接收中',
    !await shareReceiver.locator('.filecard').filter({ hasText: /^missed\.bin/ }).count());
  check('双方同时取消后重复首包也不会复活任务', await shareReceiver.locator('.filecard.failed')
    .filter({ hasText: 'both.bin' }).getByText('已取消', { exact: true }).isVisible());
  await shared.close();
  await shareReceiver.close();

  // 让浏览器拒绝建链，验证手动入口、关闭配置和失败重试都不会自动上传。
  const blocked = await mk();
  const setupRelay = () => {
    const PeerConnection = window.RTCPeerConnection;
    window.relayAttempts = 0;
    window.acks = [];
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string') {
        const msg = JSON.parse(data);
        if (msg.k === 'ack') window.acks.push(msg.received);
        if (msg.k === 'ready' && window.holdReady) {
          window.heldChannel = this;
          return;
        }
      }
      return send.call(this, data);
    };
    window.RTCPeerConnection = class {
      constructor(config) {
        if (config.iceTransportPolicy === 'relay') window.relayAttempts++;
        // CI 用本地数据通道验证 TURN 文件协议，不连接第三方。
        if (window.simulateRelay) return new PeerConnection({ iceServers: [] });
        throw new DOMException('unavailable', 'NotSupportedError');
      }
    };
  };
  await blocked.addInitScript(setupRelay);
  const sender = await enter(blocked, 'E2E发送', 'E2E003');
  const other = await mk();
  await other.addInitScript(setupRelay);
  const receiver = await enter(other, 'E2E接收', 'E2E003');
  await sender.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('2 人'));
  sender.on('request', r => { if (r.url().includes('/api/upload')) uploads++; });
  await sender.locator('input[type="file"][multiple]').setInputFiles({
    name: 'turn.txt', mimeType: 'text/plain', buffer: Buffer.alloc(1024 * 1024 + 17, 37),
  });
  await sender.locator('.attach-send').click();
  const turn = sender.getByText('使用 TURN 中继', { exact: true });
  const alternatives = sender.getByText('其他发送方式', { exact: true });
  await alternatives.waitFor();
  check('直传失败可一键重试，手填服务器选项默认收起',
    await sender.getByText('重试直连', { exact: true }).isVisible() && !await turn.isVisible());
  await alternatives.click();
  await turn.click();
  const dialog = sender.getByRole('dialog', { name: '使用 TURN 中继' });
  check('TURN 免费地址预填且打开弹窗不会使用中继',
    await dialog.locator('.input').first().inputValue() === 'free.expressturn.com:3478' &&
    await sender.evaluate(() => window.relayAttempts === 0));
  await dialog.getByLabel('TURN 用户名').fill('test-user');
  await dialog.getByLabel('TURN 密码').fill('test-value');
  await dialog.getByRole('button', { name: '用 TURN 发送此文件' }).click();
  await sender.getByText('重试 TURN 中继', { exact: true }).waitFor({ timeout: 5000 });
  check('手动 TURN 失败后保留选择，不写 KV 或本地凭据',
    uploads === 1 && await sender.evaluate(() => window.relayAttempts === 1 &&
      !JSON.stringify([localStorage, sessionStorage]).includes('test-value')));

  await sender.evaluate(() => { window.simulateRelay = true; window.pendingCard = document.querySelector('.filecard'); });
  await receiver.evaluate(() => { window.simulateRelay = true; });
  await sender.getByText('重试 TURN 中继', { exact: true }).click();
  await dialog.getByLabel('TURN 用户名').fill('test-user');
  await dialog.getByLabel('TURN 密码').fill('test-value');
  await dialog.getByRole('button', { name: '用 TURN 发送此文件' }).click();
  await sender.waitForSelector('.filecard.done', { timeout: 15000 });
  check('文件回显时复用原卡片，不重新播放动画', await sender.evaluate(() =>
    window.pendingCard === document.querySelector('.filecard.done') && !window.pendingCard.getAnimations().length));
  check('中继按小块确认并完整接收尾块', await receiver.evaluate(async () => {
    const bytes = new Uint8Array(await (await fetch(document.querySelector('.filecard.done a[download]').href)).arrayBuffer());
    return window.acks[0] === 32 * 1024 && window.acks.at(-1) === bytes.length &&
      bytes.length === 1024 * 1024 + 17 && bytes.every(b => b === 37);
  }));
  await sender.locator('.sidebar').getByText('设置', { exact: true }).click();
  const [logFile] = await Promise.all([sender.waitForEvent('download'), sender.getByText('导出诊断日志', { exact: true }).click()]);
  const log = fs.readFileSync(await logFile.path(), 'utf8');
  check('网页日志含中继结果，排除账号、密码、文件名和 SDP', log.includes('transfer.complete') &&
    !/test-user|test-value|turn\.txt|a=ice-pwd|a=candidate:|free\.expressturn/.test(log));

  // 本地房间不提供项目凭据。只给这个发送方模拟 Worker 的按需签发响应。
  const managed = await mk();
  await managed.addInitScript(setupRelay);
  let grants = 0, lateReply, blockedCancel = 0;
  await managed.routeWebSocket('**/ws?*', socket => {
    const room = socket.connectToServer();
    room.onMessage(raw => {
      const msg = JSON.parse(raw);
      if (msg.t === 'welcome') msg.managedTurn = 'rstream';
      socket.send(JSON.stringify(msg));
    });
    socket.onMessage(raw => {
      const msg = JSON.parse(raw);
      // 对端模拟中继时仍可创建普通 RTCPeerConnection，避免自动重试另建直连。
      if (msg.t === 'signal' && msg.data.kind === 'reset') return;
      if (msg.t === 'signal' && msg.data.kind === 'file-cancel') {
        blockedCancel++;
        return;
      }
      if (msg.t !== 'turn-request') return room.send(raw);
      grants++;
      const result = grants === 1 ? { error: 'quota' } : {
        server: { urls: ['turn:example.com:3478'], username: 'test-user', credential: 'test-value' }, ttl: 600,
      };
      const reply = () => socket.send(JSON.stringify({ t: 'turn-result', requestId: msg.requestId, result }));
      if (grants === 3) lateReply = reply;
      else reply();
    });
  });
  const cloud = await enter(managed, 'E2E免费发送', 'E2E004');
  const recv = await enter(other, 'E2E免费接收', 'E2E004');
  await cloud.waitForFunction(() => document.querySelector('.link-head span')?.textContent?.includes('2 人'));
  cloud.on('request', r => { if (r.url().includes('/api/upload')) uploads++; });
  const offerFile = async name => {
    await cloud.locator('input[type="file"][multiple]').setInputFiles({
      name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(65537, 17),
    });
    await cloud.locator('.attach-send').click();
    await cloud.getByText('使用免费中继', { exact: true }).waitFor({ timeout: 10000 });
  };
  await offerFile('managed.bin');
  const free = cloud.getByText('使用免费中继', { exact: true });
  check('直连失败后不自动申请免费中继', grants === 0);
  await free.click();
  await cloud.getByText(/免费中继剩余额度不足/).waitFor();
  check('共享额度不足保留自定义入口，不自动转发或上传', grants === 1 && uploads === 1 &&
    await cloud.getByText('自定义 TURN', { exact: true }).isVisible() && await recv.locator('.filecard').count() === 0);
  await cloud.evaluate(() => { window.simulateRelay = true; });
  await recv.evaluate(() => { window.simulateRelay = true; });
  await free.click();
  await cloud.waitForSelector('.filecard.done', { timeout: 15000 });
  check('单击免费中继完成发送，无需接收方配置，凭据不持久化', grants === 2 && uploads === 1 &&
    await cloud.evaluate(() => window.relayAttempts === 1 && !JSON.stringify([localStorage, sessionStorage]).includes('test-value')) &&
    await recv.evaluate(() => window.acks.at(-1) === 65537 && window.relayAttempts === 0));
  await cloud.evaluate(() => { window.simulateRelay = false; });
  await offerFile('cancel.bin');
  await free.click();
  await cloud.getByText('正在申请免费中继…', { exact: true }).waitFor();
  await cloud.getByLabel('取消传输 cancel.bin').click();
  lateReply();
  await cloud.waitForTimeout(200);
  check('申请中取消后忽略迟到的凭据', grants === 3 && await cloud.evaluate(() => window.relayAttempts === 1));

  // 挡住房间取消通知，验证只支持文件通道 abort 的旧端也能正常结束。
  for (const bySender of [true, false]) {
    const name = bySender ? 'turn-stop.bin' : 'turn-decline.bin';
    await cloud.evaluate(() => { window.simulateRelay = false; });
    await offerFile(name);
    await recv.evaluate(() => { window.holdReady = true; window.heldChannel = null; });
    await cloud.evaluate(() => { window.simulateRelay = true; });
    await free.click();
    await recv.waitForFunction(() => !!window.heldChannel);
    await (bySender ? cloud : recv).getByLabel('取消传输 ' + name).click();
    const expected = bySender ? '对方已取消发送' : '对方已取消接收';
    await (bySender ? recv : cloud).locator('.filecard.failed').filter({ hasText: name })
      .filter({ hasText: expected }).waitFor({ timeout: 4000 });
    await recv.waitForFunction(() => window.heldChannel.readyState === 'closed', null, { timeout: 4000 });
    await Promise.all([recv, cloud].map(page => page.locator('.link-chip.relay').waitFor({ state: 'hidden', timeout: 4000 })));
    check('TURN 文件通道通知' + expected + '，双方都退出中继', blockedCancel === 1);
  }
} catch (err) {
  console.error('E2E crashed:', err);
  failures.push('crash');
} finally {
  await browser?.close().catch(() => undefined);
  server.kill('SIGTERM');
  fs.rmSync(dataDir, { recursive: true, force: true });
}

if (failures.length) {
  console.log(`\n结果：${failures.length} 项失败`);
  process.exit(1);
}
console.log('\n结果：全部通过');
