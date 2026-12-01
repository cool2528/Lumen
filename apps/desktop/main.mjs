/**
 * Lumen Electron 主进程
 *
 * 启动流程：
 * 本地服务提供 App 界面；聊天默认连接云端，用户也可选择局域网服务。
 */
import { app, BrowserWindow, Menu, Tray, shell, dialog, ipcMain, session } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = process.argv.includes('--dev');

let mainWindow = null;
let tray = null;
let serverProc = null;
let childPort = 0;
let isQuitting = false;
const DEFAULT_CLOUD_URL = 'https://glmd.de5.net';
const settingsPath = path.join(app.getPath('userData'), 'connection.json');
let connection = readConnection();

const RES_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'web')
  : path.resolve(__dirname, '../web/dist');

function getPort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function waitHealth(port, tries = 60) {
  return new Promise((resolve, reject) => {
    const tick = (n) => {
      http
        .get(`http://127.0.0.1:${port}/api/health`, (res) => {
          res.resume();
          if (res.statusCode === 200) resolve();
          else retry(n);
        })
        .on('error', () => retry(n));
    };
    const retry = (n) => {
      if (n <= 0) reject(new Error('服务启动超时'));
      else setTimeout(() => tick(n - 1), 250);
    };
    tick(tries);
  });
}

function normalizeOrigin(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error('请输入完整的服务器地址，例如 https://example.com');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入完整的服务器地址，例如 https://example.com');
  }
  return url.origin;
}

function normalizeProxyOrigin(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error('请输入有效的代理地址，例如 http://127.0.0.1:7890');
  }
  const hostIsValid = /^[a-z0-9.-]+$/i.test(url.hostname) || /^\[[0-9a-f:.]+\]$/i.test(url.hostname);
  if (!['http:', 'https:', 'socks5:'].includes(url.protocol) || !hostIsValid ||
      url.username || url.password || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    throw new Error('代理地址需使用 HTTP、HTTPS 或 SOCKS5，且不包含账号密码或路径');
  }
  return `${url.protocol}//${url.host}`;
}

function readConnection() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch {
    // 首次启动或配置文件损坏时恢复默认值。
  }
  if (!saved || typeof saved !== 'object') saved = {};
  let cloudUrl = DEFAULT_CLOUD_URL;
  try {
    cloudUrl = normalizeOrigin(process.env.LUMEN_URL || saved.cloudUrl || DEFAULT_CLOUD_URL);
  } catch {
    // 无效的旧地址不阻止 App 启动。
  }
  let proxyUrl = '';
  try {
    if (saved.proxyUrl) proxyUrl = normalizeProxyOrigin(saved.proxyUrl);
  } catch {
    // 无效的旧代理配置不阻止 App 启动。
  }
  const proxyMode = saved.proxyMode === 'direct' ? 'direct' :
    saved.proxyMode === 'custom' && proxyUrl ? 'custom' : 'system';
  return { mode: process.env.LUMEN_URL ? 'cloud' : saved.mode === 'lan' ? 'lan' : 'cloud', cloudUrl, proxyMode, proxyUrl };
}

function lanAddress() {
  const candidates = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal && !address.address.startsWith('169.254.')) {
        const virtual = /^(utun|tun|tap|wg|docker|veth|vmnet|vbox|bridge)/i.test(name);
        candidates.push({ address: address.address, virtual });
      }
    }
  }
  candidates.sort((a, b) => Number(a.virtual) - Number(b.virtual));
  return candidates[0]?.address || null;
}

function connectionInfo() {
  const ip = lanAddress();
  return {
    ...connection,
    localOrigin: `http://127.0.0.1:${childPort}`,
    lanOrigin: ip ? `http://${ip}:${childPort}` : null,
  };
}

async function startServer(mode = connection.mode) {
  if (!childPort) childPort = await getPort();

  // 打包后使用 esbuild 预编译的 server.mjs；开发态使用本地构建产物。
  const serverScript = app.isPackaged
    ? path.join(process.resourcesPath, 'server/server.mjs')
    : path.resolve(__dirname, '../server/dist/index.mjs');

  const nodeBin = process.execPath; // Electron 自带 Node 运行时

  serverProc = spawn(nodeBin, [serverScript], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(childPort),
      LUMEN_HOST: mode === 'lan' ? '0.0.0.0' : '127.0.0.1',
      LUMEN_WEB_DIST: RES_DIR,
      LUMEN_DATA: path.join(app.getPath('userData'), 'relay'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  serverProc.stdout.on('data', (d) => process.stdout.write(`[lumen-server] ${d}`));
  serverProc.stderr.on('data', (d) => process.stderr.write(`[lumen-server] ${d}`));

  const child = serverProc;
  let onError;
  let onExit;
  const failed = new Promise((_, reject) => {
    onError = (err) => reject(err);
    onExit = (code) => reject(new Error(`本地服务提前退出（${code ?? '已终止'}）`));
    child.once('error', onError);
    child.once('exit', onExit);
  });
  try {
    await Promise.race([waitHealth(childPort), failed]);
  } finally {
    child.removeListener('error', onError);
    child.removeListener('exit', onExit);
  }
  return `http://127.0.0.1:${childPort}`;
}

async function stopServer() {
  const child = serverProc;
  serverProc = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    if (!child.kill('SIGTERM')) {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function applyProxy(settings) {
  const config = settings.mode === 'lan' || settings.proxyMode === 'direct'
    ? { mode: 'direct' }
    : settings.proxyMode === 'custom'
      ? { mode: 'fixed_servers', proxyRules: settings.proxyUrl, proxyBypassRules: '<local>' }
      : { mode: 'system' };
  await session.defaultSession.setProxy(config);
  // Chromium 可能复用旧连接，关闭连接后新的设置才会立即生效。
  await session.defaultSession.closeAllConnections();
}

async function updateConnection(next) {
  if (!next || !['cloud', 'lan'].includes(next.mode)) throw new Error('请选择有效的连接方式');
  if (next.mode === 'cloud' && !['system', 'direct', 'custom'].includes(next.proxyMode)) {
    throw new Error('请选择有效的代理方式');
  }
  const updated = {
    mode: next.mode,
    cloudUrl: next.mode === 'lan' ? connection.cloudUrl : normalizeOrigin(next.cloudUrl),
    proxyMode: next.mode === 'lan' ? connection.proxyMode : next.proxyMode,
    proxyUrl: next.mode === 'cloud' && next.proxyMode === 'custom'
      ? normalizeProxyOrigin(next.proxyUrl) : connection.proxyUrl,
  };
  const previous = connection;
  if (updated.mode !== previous.mode) {
    await stopServer();
    try {
      await startServer(updated.mode);
    } catch (err) {
      await stopServer();
      await startServer(previous.mode);
      throw err;
    }
  }
  const proxyChanged = updated.mode !== previous.mode || updated.proxyMode !== previous.proxyMode || updated.proxyUrl !== previous.proxyUrl;
  try {
    if (proxyChanged) await applyProxy(updated);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(updated), { mode: 0o600 });
  } catch (err) {
    if (proxyChanged) await applyProxy(previous).catch(() => {});
    if (updated.mode !== previous.mode) {
      await stopServer();
      await startServer(previous.mode);
    }
    throw new Error(`无法应用连接设置：${err.message}`);
  }
  connection = updated;
  return connectionInfo();
}

ipcMain.on('lumen:get-connection', (event) => {
  event.returnValue = event.sender === mainWindow?.webContents ? connectionInfo() : null;
});
ipcMain.handle('lumen:set-connection', async (event, next) => {
  if (event.sender !== mainWindow?.webContents) throw new Error('无权修改连接设置');
  return updateConnection(next);
});

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 660,
    minHeight: 520,
    show: false,
    title: 'Lumen 流明',
    backgroundColor: '#070c17',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.loadURL(url);
  mainWindow.once('ready-to-show', () => mainWindow?.show());

  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target).catch(() => {});
    return { action: 'deny' };
  });

  mainWindow.on('close', (e) => {
    if (app.isPackaged && !isDev && !isQuitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function buildMenu() {
  const template = [
    ...(process.platform === 'darwin'
      ? [{ label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit' }] }]
      : []),
    {
      label: 'Lumen',
      submenu: [
        {
          label: '复制链接地址',
          click: async () => {
            const url = await getServerUrl();
            await clipboardWrite(url);
          },
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function getServerUrl() {
  const info = connectionInfo();
  return connection.mode === 'lan' ? info.lanOrigin || info.localOrigin : connection.cloudUrl;
}

async function clipboardWrite(text) {
  const { clipboard } = await import('electron');
  clipboard.writeText(text);
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, 'icons/icon.png');
    tray = new Tray(iconPath);
    tray.setToolTip('Lumen 流明');
    tray.on('click', () => {
      if (mainWindow?.isVisible()) mainWindow.hide();
      else {
        mainWindow?.show();
        mainWindow?.focus();
      }
    });
    tray.on('right-click', () => {
      const ctx = Menu.buildFromTemplate([
        { label: '打开 Lumen', click: () => mainWindow?.show() },
        { label: '退出', click: () => app.quit() },
      ]);
      tray?.popUpContextMenu(ctx);
    });
  } catch {
    /* 图标缺失时跳过托盘 */
  }
}

/* ───────────── 生命周期 ───────────── */

app.whenReady().then(async () => {
  try {
    const url = await startServer();
    await applyProxy(connection);
    buildMenu();
    createTray();
    createWindow(url);
  } catch (err) {
    dialog.showErrorBox('Lumen 启动失败', String(err));
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (!mainWindow) {
    createWindow(`http://127.0.0.1:${childPort}`);
  } else {
    mainWindow.show();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
  }
});
