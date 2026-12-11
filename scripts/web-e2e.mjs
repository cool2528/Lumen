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
    LUMEN_HOST: '127.0.0.1',
    LUMEN_DATA: dataDir,
    LUMEN_WEB_DIST: path.join(root, 'apps/web/dist'),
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
    args: ['--no-sandbox'],
  });

  const mk = () => browser.newContext({ viewport: { width: 1280, height: 800 } });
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

  // 搜索高亮
  await pageA.fill('.composer-input', '苹果香蕉苹果');
  await pageA.press('.composer-input', 'Enter');
  await pageB.waitForTimeout(600);
  await pageB.locator('button[aria-label="搜索消息"]').click();
  await pageB.fill('.search-bar input', '苹果');
  await pageB.waitForTimeout(500);
  check('搜索命中并高亮', (await pageB.locator('mark.search-hl').count()) >= 2
    && ((await pageB.locator('.search-count').textContent()) || '').includes('1/1'));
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
