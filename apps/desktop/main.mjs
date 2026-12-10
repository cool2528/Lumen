/**
 * Lumen Electron 主进程
 *
 * 启动流程：
 * 本地服务提供 App 界面；聊天默认连接云端，用户也可选择局域网服务。
 */
import { app, BrowserWindow, Menu, Tray, shell, dialog, ipcMain, session, globalShortcut, screen } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { isIPv4 } from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createDiagnosticLog } from './diagnostics.mjs';
import { AUTO_UDP_RANGE, createPortMapper } from './port-mapping.mjs';
import { findTailnetAddress } from './tailnet.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = process.argv.includes('--dev');

let mainWindow = null;
let tray = null;
let serverProc = null;
let childPort = 0;
let activeTailnetHost = null;
let tailnetAvailable = false;
let isQuitting = false;
const incomingFiles = new Map();
/** 本次会话经 Lumen 保存成功的路径白名单（供「打开文件/文件夹」用，不信任渲染进程传入的任意路径） */
const savedPaths = new Set();
const DEFAULT_CLOUD_URL = 'https://glmd.de5.net';
const settingsPath = path.join(app.getPath('userData'), 'connection.json');
const windowStatePath = path.join(app.getPath('userData'), 'window-state.json');
const themePrefPath = path.join(app.getPath('userData'), 'ui-theme.json');

/* 单实例：再次启动只聚焦已有窗口，避免双开双服务 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible() && mainWindow.isFocused() && !mainWindow.isMinimized()) mainWindow.hide();
  else showMainWindow();
}

/** 界面主题持久化读取（供窗口底色，跟随渲染进程 applyTheme 写入） */
function readThemeBackground() {
  try {
    const value = JSON.parse(fs.readFileSync(themePrefPath, 'utf8'))?.theme;
    return value === 'light' ? '#edf1f6' : '#070b14';
  } catch {
    return '#070b14';
  }
}

function readWindowState() {
  try {
    const saved = JSON.parse(fs.readFileSync(windowStatePath, 'utf8'));
    const b = saved?.bounds;
    if (!b || ![b.x, b.y, b.width, b.height].every((n) => Number.isFinite(n))) return null;
    if (b.width < 660 || b.height < 520) return null;
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y < a.y + a.height - 40 && b.y + b.height > a.y + 40;
    });
    return visible ? { bounds: b, maximized: Boolean(saved.maximized) } : null;
  } catch {
    return null;
  }
}

let windowStateTimer = null;
function scheduleWindowStateSave() {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(saveWindowState, 300);
  windowStateTimer.unref?.();
}
function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const data = { bounds: mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() };
    fs.writeFileSync(windowStatePath, JSON.stringify(data), { mode: 0o600 });
  } catch { /* 状态记忆失败不阻断使用 */ }
}
const incomingRoot = path.join(app.getPath('userData'), 'incoming');
const diagnostics = createDiagnosticLog(path.join(app.getPath('userData'), 'diagnostics'), app.getVersion());
const portMapper = createPortMapper();
const incomingSessionDir = path.join(incomingRoot, `${process.pid}-${randomBytes(8).toString('hex')}`);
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

function udpPortRange(ports) {
  if (ports === '') return { min: 0, max: 0 };
  const match = typeof ports === 'string' && /^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/.exec(ports.trim());
  const min = match && Number(match[1]);
  const max = match && Number(match[2] || match[1]);
  if (!match || min < 1024 || max < min || max > 65535) {
    throw new Error('请输入 1024 到 65535 之间的 UDP 端口或连续范围，例如 48200-48215');
  }
  return { min, max };
}

function usesRouterMapping(settings) {
  return settings.mode === 'cloud' && settings.autoMapPorts && !settings.forwardedPorts;
}

function effectiveUdpRange(settings) {
  return usesRouterMapping(settings) ? AUTO_UDP_RANGE : udpPortRange(settings.mode === 'cloud' ? settings.forwardedPorts : '');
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
  let forwardedPorts = '';
  try {
    if (saved.forwardedPorts && udpPortRange(saved.forwardedPorts).min) forwardedPorts = saved.forwardedPorts.trim();
  } catch { /* Use normal ICE if an old preference is invalid. */ }
  const mode = !process.env.LUMEN_URL && ['lan', 'tailnet'].includes(saved.mode) ? saved.mode : 'cloud';
  return { mode, cloudUrl, proxyMode, proxyUrl, forwardedPorts, autoMapPorts: saved.autoMapPorts !== false };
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
    webrtcUdpRange: effectiveUdpRange(connection),
    version: app.getVersion(),
    localOrigin: `http://127.0.0.1:${childPort}`,
    lanOrigin: ip ? `http://${ip}:${childPort}` : null,
    tailnetAvailable,
    tailnetOrigin: activeTailnetHost ? `http://${activeTailnetHost}:${childPort}` : null,
  };
}

async function startServer(mode, tailnetHost = null) {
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
      LUMEN_TAILNET_HOST: tailnetHost || '',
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
  activeTailnetHost = tailnetHost;
  return `http://127.0.0.1:${childPort}`;
}

async function stopServer() {
  activeTailnetHost = null;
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
  const config = settings.mode !== 'cloud' || settings.proxyMode === 'direct'
    ? { mode: 'direct' }
    : settings.proxyMode === 'custom'
      ? { mode: 'fixed_servers', proxyRules: settings.proxyUrl, proxyBypassRules: '<local>' }
      : { mode: 'system' };
  await session.defaultSession.setProxy(config);
  // Chromium 可能复用旧连接，关闭连接后新的设置才会立即生效。
  await session.defaultSession.closeAllConnections();
  logProxy(settings);
}

function logProxy(settings) {
  const fields = { mode: settings.mode, proxyMode: settings.proxyMode };
  const target = settings.mode === 'cloud' ? settings.cloudUrl : 'http://127.0.0.1';
  void session.defaultSession.resolveProxy(target).then(rules => {
    const effectiveProxy = rules.split(/[ ;]/, 1)[0] || 'unknown';
    diagnostics.record('socket.proxy', { ...fields, effectiveProxy });
  }).catch(() => diagnostics.record('socket.proxy', { ...fields, effectiveProxy: 'unknown' }));
}

async function updateConnection(next) {
  if (!next || !['cloud', 'lan', 'tailnet'].includes(next.mode)) throw new Error('请选择有效的连接方式');
  if (next.mode === 'cloud' && !['system', 'direct', 'custom'].includes(next.proxyMode)) {
    throw new Error('请选择有效的代理方式');
  }
  const updated = {
    mode: next.mode,
    cloudUrl: next.mode === 'cloud' ? normalizeOrigin(next.cloudUrl) : connection.cloudUrl,
    proxyMode: next.mode === 'cloud' ? next.proxyMode : connection.proxyMode,
    proxyUrl: next.mode === 'cloud' && next.proxyMode === 'custom'
      ? normalizeProxyOrigin(next.proxyUrl) : connection.proxyUrl,
    forwardedPorts: next.mode === 'cloud' && next.forwardedPorts !== undefined ? next.forwardedPorts : connection.forwardedPorts,
    autoMapPorts: next.mode === 'cloud' && typeof next.autoMapPorts === 'boolean' ? next.autoMapPorts : connection.autoMapPorts,
  };
  const udpRange = effectiveUdpRange(updated);
  const previous = connection;
  const previousTailnetHost = activeTailnetHost;
  const tailnetHost = updated.mode === 'tailnet' ? await findTailnetAddress() : null;
  if (updated.mode === 'tailnet') {
    tailnetAvailable = Boolean(tailnetHost);
    if (!tailnetHost) throw new Error('Tailscale 当前未连接，可以选择云端模式直接入房');
  }
  const serverChanged = updated.mode !== previous.mode || tailnetHost !== previousTailnetHost;
  if (serverChanged) {
    await stopServer();
    try {
      await startServer(updated.mode, tailnetHost);
    } catch (err) {
      await stopServer();
      await startServer(previous.mode, previousTailnetHost);
      throw err;
    }
  }
  const proxyChanged = updated.mode !== previous.mode || updated.proxyMode !== previous.proxyMode || updated.proxyUrl !== previous.proxyUrl;
  const previousRange = effectiveUdpRange(previous);
  const portsChanged = udpRange.min !== previousRange.min || udpRange.max !== previousRange.max;
  try {
    if (proxyChanged) await applyProxy(updated);
    if (portsChanged) mainWindow.webContents.setWebRTCUDPPortRange(udpRange);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(updated), { mode: 0o600 });
  } catch (err) {
    if (proxyChanged) await applyProxy(previous).catch(() => {});
    if (portsChanged) mainWindow?.webContents.setWebRTCUDPPortRange(effectiveUdpRange(previous));
    if (serverChanged) {
      await stopServer();
      await startServer(previous.mode, previousTailnetHost);
    }
    throw new Error(`无法应用连接设置：${err.message}`);
  }
  connection = updated;
  if (portsChanged || serverChanged) void portMapper.clear();
  if (!proxyChanged && updated.cloudUrl !== previous.cloudUrl) logProxy(updated);
  return connectionInfo();
}

ipcMain.on('lumen:get-connection', (event) => {
  event.returnValue = event.sender === mainWindow?.webContents ? connectionInfo() : null;
});

function fromLocalWindow(event) {
  return event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url.startsWith(`http://127.0.0.1:${childPort}/`);
}

ipcMain.handle('lumen:set-connection', async (event, next) => {
  if (!fromLocalWindow(event)) throw new Error('无权修改连接设置');
  return updateConnection(next);
});

ipcMain.handle('lumen:check-tailnet', async (event) => {
  return fromLocalWindow(event) && Boolean(await findTailnetAddress());
});

function validMappingOwner(owner) {
  return typeof owner === 'string' && /^[a-z0-9]{20}$/.test(owner);
}

ipcMain.handle('lumen:map-rtc-udp', async (event, request) => {
  if (!fromLocalWindow(event) || isQuitting || !usesRouterMapping(connection)) return null;
  const { owner, port, address } = request || {};
  if (!validMappingOwner(owner) || !Number.isInteger(port) || port < AUTO_UDP_RANGE.min || port > AUTO_UDP_RANGE.max ||
      (address != null && (typeof address !== 'string' || !isIPv4(address)))) return null;
  const mapping = await portMapper.acquire(owner, port, address);
  diagnostics.record('rtc.router-map', { ok: Boolean(mapping), port: mapping?.port, relatedPort: port, server: mapping?.method });
  return mapping;
});

ipcMain.on('lumen:release-rtc-udp', (event, owner) => {
  if (fromLocalWindow(event) && validMappingOwner(owner)) portMapper.release(owner);
});

ipcMain.on('lumen:diagnostic', (event, name, fields) => {
  if (!fromLocalWindow(event)) return;
  diagnostics.record(name, fields);
});

function requireMainWindow(event) {
  if (event.sender !== mainWindow?.webContents) throw new Error('无权执行此操作');
}

function validTransferId(id) {
  return typeof id === 'string' && /^[a-z0-9-]{6,64}$/.test(id);
}

function safeFileName(name) {
  return String(name || 'file').replace(/[\\/<>:"|?*\x00-\x1f]/g, '_').slice(0, 180) || 'file';
}

function fileError(err) {
  if (err?.code === 'ENOSPC') return new Error('磁盘空间不足，请清理空间后重试');
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return new Error('没有文件写入权限，请选择其他保存位置');
  return err;
}

async function cleanupOldIncoming() {
  const sessions = await fs.promises.readdir(incomingRoot, { withFileTypes: true }).catch(() => []);
  for (const dir of sessions) {
    const match = /^(\d+)-[a-f0-9]{16}$/.exec(dir.name);
    if (!dir.isDirectory() || !match) continue;
    let alive = true;
    try { process.kill(Number(match[1]), 0); } catch (err) { alive = err.code !== 'ESRCH' && err.code !== 'EINVAL'; }
    if (alive) continue;
    const oldDir = path.join(incomingRoot, dir.name);
    const files = await fs.promises.readdir(oldDir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (file.isFile() && /^[a-f0-9]{32}\.part$/.test(file.name)) {
        await fs.promises.unlink(path.join(oldDir, file.name)).catch(() => {});
      }
    }
    await fs.promises.rmdir(oldDir).catch(() => {});
  }
}

async function chooseSavePath(name) {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: '保存文件',
    defaultPath: path.join(app.getPath('downloads'), safeFileName(name)),
  });
  return result.canceled ? null : result.filePath || null;
}

async function writeAll(handle, value) {
  const buffer = Buffer.from(value);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error('写入文件失败');
    offset += bytesWritten;
  }
}

async function saveStream(event, id, destination, source, expected) {
  const temp = path.join(path.dirname(destination), `.${path.basename(destination)}.${randomBytes(8).toString('hex')}.part`);
  let handle;
  let received = 0;
  let lastUpdate = 0;
  try {
    handle = await fs.promises.open(temp, 'wx', 0o600);
    for await (const chunk of source) {
      await writeAll(handle, chunk);
      received += chunk.byteLength;
      if (received > expected) throw new Error('文件大小与消息不一致');
      const now = Date.now();
      if (now - lastUpdate >= 100 || received === expected) {
        if (!event.sender.isDestroyed()) event.sender.send('lumen:download-progress', { id, received, total: expected });
        lastUpdate = now;
      }
    }
    if (received !== expected) throw new Error('文件数据不完整，请重试');
    await handle.close();
    handle = null;
    await fs.promises.rename(temp, destination);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.promises.unlink(temp).catch(() => {});
    throw fileError(err);
  }
}

ipcMain.handle('lumen:download', async (event, { id, url, name, size } = {}) => {
  requireMainWindow(event);
  if (!validTransferId(id) || !Number.isSafeInteger(size) || size < 0) throw new Error('无效的文件信息');
  const target = new URL(url);
  const expectedOrigin = connection.mode === 'cloud' ? connection.cloudUrl : `http://127.0.0.1:${childPort}`;
  if (target.origin !== expectedOrigin || !/^\/api\/file\/[a-z0-9-]{6,64}$/.test(target.pathname) || target.search || target.hash) {
    throw new Error('无效的文件下载地址');
  }
  const destination = await chooseSavePath(name);
  if (!destination) return { cancelled: true };
  const response = await session.defaultSession.fetch(target.href, { redirect: 'error', cache: 'no-store' });
  if (!response.ok) {
    if (response.status === 404) throw new Error('文件不存在、尚未同步或已过期，请稍后重试');
    throw new Error(`下载失败（${response.status}）`);
  }
  if (!response.body) throw new Error('下载响应为空');
  await saveStream(event, id, destination, response.body, size);
  savedPaths.add(destination);
  return { cancelled: false, path: destination };
});

ipcMain.handle('lumen:receive-start', async (event, { id, size } = {}) => {
  requireMainWindow(event);
  if (!validTransferId(id) || !Number.isSafeInteger(size) || size < 0) throw new Error('无效的接收文件信息');
  const dir = incomingSessionDir;
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 }).catch((err) => { throw fileError(err); });
  const space = await fs.promises.statfs(dir).catch(() => null);
  if (space && size > Math.max(0, space.bavail * space.bsize - 16 * 1024 * 1024)) {
    throw new Error('磁盘空间不足，请清理空间后重试');
  }
  const token = randomBytes(16).toString('hex');
  const temp = path.join(dir, `${token}.part`);
  const handle = await fs.promises.open(temp, 'wx', 0o600).catch((err) => { throw fileError(err); });
  incomingFiles.set(token, { temp, handle, size, written: 0, complete: false, owned: true });
  return token;
});

ipcMain.handle('lumen:receive-write', async (event, { token, data } = {}) => {
  requireMainWindow(event);
  const entry = incomingFiles.get(token);
  if (!entry || entry.complete || !(data instanceof ArrayBuffer) || data.byteLength > 2 * 1024 * 1024 || entry.written + data.byteLength > entry.size) {
    throw new Error('无效的文件分块');
  }
  await writeAll(entry.handle, data).catch((err) => { throw fileError(err); });
  entry.written += data.byteLength;
});

ipcMain.handle('lumen:receive-finish', async (event, token) => {
  requireMainWindow(event);
  const entry = incomingFiles.get(token);
  if (!entry || entry.complete || entry.written !== entry.size) throw new Error('接收的文件不完整');
  await entry.handle.close();
  entry.handle = null;
  entry.complete = true;
});

async function discardIncoming(token) {
  const entry = incomingFiles.get(token);
  if (!entry) return;
  incomingFiles.delete(token);
  if (entry.handle) await entry.handle.close().catch(() => {});
  if (entry.owned) await fs.promises.unlink(entry.temp).catch(() => {});
}

ipcMain.handle('lumen:receive-discard', async (event, token) => {
  requireMainWindow(event);
  await discardIncoming(token);
});

ipcMain.handle('lumen:receive-save', async (event, { id, token, name } = {}) => {
  requireMainWindow(event);
  if (!validTransferId(id)) throw new Error('无效的文件信息');
  const entry = incomingFiles.get(token);
  if (!entry?.complete) throw new Error('文件尚未接收完成或已失效');
  const destination = await chooseSavePath(name);
  if (!destination) return { cancelled: true };
  if (entry.owned) {
    try {
      await fs.promises.rename(entry.temp, destination);
      entry.temp = destination;
      entry.owned = false;
      savedPaths.add(destination);
      return { cancelled: false, path: destination };
    } catch (err) {
      if (err.code !== 'EXDEV') throw fileError(err);
    }
  }
  await saveStream(event, id, destination, fs.createReadStream(entry.temp), entry.size);
  if (entry.owned) {
    await fs.promises.unlink(entry.temp).catch(() => {});
    entry.temp = destination;
    entry.owned = false;
  }
  savedPaths.add(destination);
  return { cancelled: false, path: destination };
});

ipcMain.handle('lumen:open-saved', async (event, { path: target, kind } = {}) => {
  requireMainWindow(event);
  if (typeof target !== 'string' || !savedPaths.has(target)) {
    throw new Error('只能打开本次会话中通过 Lumen 保存的文件');
  }
  if (kind === 'folder') {
    shell.showItemInFolder(target);
    return true;
  }
  const error = await shell.openPath(target);
  if (error) throw new Error(error);
  return true;
});

/* 自绘标题栏的窗口控制：只接受主窗口自身的请求 */
function fromMainWindow(event) {
  return event.sender === mainWindow?.webContents;
}

function broadcastMaximized() {
  scheduleWindowStateSave();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lumen:window-maximized', mainWindow.isMaximized());
  }
}

ipcMain.on('lumen:window-minimize', (event) => {
  if (fromMainWindow(event)) mainWindow?.minimize();
});

ipcMain.on('lumen:window-toggle-maximize', (event) => {
  if (!fromMainWindow(event) || !mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

ipcMain.on('lumen:window-close', (event) => {
  // 走正式 close 流程：打包版下沿用既有「关闭到托盘」行为
  if (fromMainWindow(event)) mainWindow?.close();
});

ipcMain.handle('lumen:window-is-maximized', (event) => fromMainWindow(event) && Boolean(mainWindow?.isMaximized()));

ipcMain.on('lumen:window-focus', (event) => {
  if (fromMainWindow(event)) showMainWindow();
});

ipcMain.on('lumen:set-theme-pref', (event, theme) => {
  if (!fromMainWindow(event) || (theme !== 'light' && theme !== 'dark')) return;
  try {
    fs.mkdirSync(path.dirname(themePrefPath), { recursive: true });
    fs.writeFileSync(themePrefPath, JSON.stringify({ theme }), { mode: 0o600 });
  } catch { /* 持久化失败时仅本次窗口底色生效 */ }
  mainWindow?.setBackgroundColor(theme === 'light' ? '#edf1f6' : '#070b14');
});

ipcMain.handle('lumen:get-login-item', (event) => fromMainWindow(event) && app.getLoginItemSettings().openAtLogin);

ipcMain.handle('lumen:set-login-item', (event, enabled) => {
  if (!fromMainWindow(event)) throw new Error('无权修改开机自启');
  if (!app.isPackaged) throw new Error('开发模式下无法设置开机自启，请在打包版中设置');
  app.setLoginItemSettings({
    openAtLogin: Boolean(enabled),
    ...(process.platform === 'darwin' ? { openAsHidden: true } : {}),
  });
  return app.getLoginItemSettings().openAtLogin;
});

function createWindow(url) {
  const savedState = readWindowState();
  mainWindow = new BrowserWindow({
    ...(savedState ? savedState.bounds : { width: 1180, height: 780 }),
    minWidth: 660,
    minHeight: 520,
    show: false,
    title: 'Lumen 流明',
    // 无边框窗口：标题栏由渲染进程自绘（三平台一致），见 TitleBar.tsx
    frame: false,
    backgroundColor: readThemeBackground(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  if (savedState?.maximized) mainWindow.maximize();
  mainWindow.on('resize', scheduleWindowStateSave);
  mainWindow.on('move', scheduleWindowStateSave);
  mainWindow.on('maximize', broadcastMaximized);
  mainWindow.on('unmaximize', broadcastMaximized);
  mainWindow.webContents.setWebRTCUDPPortRange(effectiveUdpRange(connection));
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) void portMapper.clear();
  });
  mainWindow.webContents.on('render-process-gone', () => { void portMapper.clear(); });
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
    void portMapper.clear();
    mainWindow = null;
  });
}

async function exportDiagnostics() {
  let temporary;
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = ['Lumen', app.getVersion(), process.platform, stamp].join('-') + '.log';
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出连接诊断日志',
      defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: '连接诊断日志', extensions: ['log'] }],
    });
    if (canceled || !filePath) return;
    temporary = filePath + '.' + randomBytes(6).toString('hex') + '.part';
    await fs.promises.writeFile(temporary, diagnostics.snapshot(), { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(temporary, filePath);
  } catch (err) {
    if (temporary) await fs.promises.unlink(temporary).catch(() => {});
    dialog.showErrorBox('诊断日志导出失败', fileError(err).message);
  }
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
        { id: 'export-connection-log', label: '导出连接诊断日志…', click: exportDiagnostics },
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
  if (connection.mode === 'cloud') return connection.cloudUrl;
  return (connection.mode === 'tailnet' ? info.tailnetOrigin : info.lanOrigin) || info.localOrigin;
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

if (gotSingleInstanceLock) app.whenReady().then(async () => {
  try {
    diagnostics.record('app.start', { mode: connection.mode, proxyMode: connection.proxyMode });
    session.defaultSession.webRequest.onErrorOccurred(details => {
      if (details.resourceType === 'webSocket' && details.webContentsId === mainWindow?.webContents.id) {
        diagnostics.record('socket.network-error', { error: details.error.replace(/^net::/, '') });
      }
    });
    await cleanupOldIncoming();
    const detectedTailnetHost = await findTailnetAddress();
    tailnetAvailable = Boolean(detectedTailnetHost);
    if (connection.mode === 'tailnet' && !tailnetAvailable) connection = { ...connection, mode: 'cloud' };
    const tailnetHost = connection.mode === 'tailnet' ? detectedTailnetHost : null;
    const url = await startServer(connection.mode, tailnetHost).catch(async (error) => {
      if (!tailnetHost) throw error;
      diagnostics.record('socket.tailnet-unavailable', { reason: 'listen-failed' });
      await stopServer();
      connection = { ...connection, mode: 'cloud' };
      return startServer(connection.mode);
    });
    await applyProxy(connection);
    buildMenu();
    createTray();
    createWindow(url);
    if (!globalShortcut.register('CommandOrCtrl+Shift+L', toggleMainWindow)) {
      diagnostics.record('app.shortcut-unavailable', { accelerator: 'CommandOrCtrl+Shift+L' });
    }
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

app.on('before-quit', (event) => {
  if (isQuitting) return;
  isQuitting = true;
  saveWindowState();
  globalShortcut.unregisterAll();
  const mappings = portMapper.clear();
  if (mappings) {
    event.preventDefault();
    const deadline = new Promise(resolve => setTimeout(resolve, 900).unref());
    void Promise.race([mappings, deadline]).then(() => app.quit(), () => app.quit());
  }
  diagnostics.record('app.quit');
  diagnostics.flush();
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
  }
  for (const entry of incomingFiles.values()) {
    try { if (entry.handle?.fd !== undefined) fs.closeSync(entry.handle.fd); } catch { /* 已关闭 */ }
    try { if (entry.owned) fs.unlinkSync(entry.temp); } catch { /* 已清理 */ }
  }
  incomingFiles.clear();
  try { fs.rmdirSync(incomingSessionDir); } catch { /* 目录不存在或仍有文件 */ }
});
