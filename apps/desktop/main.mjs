/**
 * Lumen Electron 主进程
 *
 * 启动流程：
 *   1. 在随机端口拉起已打包的内置 Node 服务端
 *   2. 等待 /api/health 就绪
 *   3. 创建无边框程度较低的 BrowserWindow，加载 http://127.0.0.1:<port>
 *   4. 托盘常驻 + 关闭时隐藏（可配置）
 *
 * 也支持 LUMEN_URL 环境变量直接加载已部署的 Cloudflare Workers 地址。
 */
import { app, BrowserWindow, Menu, Tray, shell, dialog } from 'electron';
import { spawn } from 'node:child_process';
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

async function startServer() {
  const target = process.env.LUMEN_URL;
  if (target) return target.replace(/\/$/, '');

  childPort = await getPort();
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
      LUMEN_HOST: '127.0.0.1',
      LUMEN_WEB_DIST: RES_DIR,
      LUMEN_DATA: path.join(app.getPath('userData'), 'relay'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  serverProc.stdout.on('data', (d) => process.stdout.write(`[lumen-server] ${d}`));
  serverProc.stderr.on('data', (d) => process.stderr.write(`[lumen-server] ${d}`));

  await waitHealth(childPort);
  return `http://127.0.0.1:${childPort}`;
}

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
  return process.env.LUMEN_URL || `http://127.0.0.1:${childPort}`;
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
    const url = process.env.LUMEN_URL || `http://127.0.0.1:${childPort}`;
    createWindow(url);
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
