// Isolated local fixtures shared by the SDK probe and desktop integration tests.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox, webkit } from 'playwright-core';

export const root = path.resolve(import.meta.dirname, '..');
const serverEntry = path.join(root, 'apps/server/dist/index.mjs');
const web = path.join(root, 'apps/web/dist');

export const testBrowser = process.env.SENDSHUTTLE_BROWSER || process.env.LUMEN_BROWSER || 'chrome';

export async function launchBrowser(name = testBrowser) {
  if (name === 'firefox') return firefox.launch();
  if (name === 'webkit') return webkit.launch();
  const paths = name === 'edge'
    ? [process.env.EDGE_BIN, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/microsoft-edge']
    : [process.env.CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'];
  const executablePath = paths.find(p => p && existsSync(p));
  return chromium.launch({ executablePath, channel: !executablePath && name === 'edge' ? 'msedge' : undefined,
    args: ['--allow-loopback-in-peer-connection'] });
}

export async function startRoom(data) {
  if (!existsSync(serverEntry) || !existsSync(path.join(web, 'index.html'))) throw new Error('请先执行 npm run build');
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, PORT: String(port), SENDSHUTTLE_HOST: '127.0.0.1', SENDSHUTTLE_TAILNET_HOST: '',
      SENDSHUTTLE_DATA: data, SENDSHUTTLE_WEB_DIST: web },
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 60 && server.exitCode === null; i++) {
    const response = await fetch(url + '/api/health').catch(() => null);
    if (response?.ok) return { server, url };
    await delay(150);
  }
  server.kill();
  throw new Error('本地房间服务启动失败');
}
