/** 桌面连接、诊断和文件收发的受限接口。 */
const { contextBridge, ipcRenderer } = require('electron');
const connection = ipcRenderer.sendSync('lumen:get-connection');

contextBridge.exposeInMainWorld('lumenDesktop', {
  platform: process.platform,
  version: connection?.version,
  isDesktop: true,
  connection,
  recordDiagnostic: (name, fields) => ipcRenderer.send('lumen:diagnostic', name, fields),
  setConnection: (settings) => ipcRenderer.invoke('lumen:set-connection', settings),
  checkTailnet: () => ipcRenderer.invoke('lumen:check-tailnet'),
  mapRtcUdp: (details) => ipcRenderer.invoke('lumen:map-rtc-udp', details),
  releaseRtcUdp: (owner) => ipcRenderer.send('lumen:release-rtc-udp', owner),
  download: (details) => ipcRenderer.invoke('lumen:download', details),
  receiveStart: (details) => ipcRenderer.invoke('lumen:receive-start', details),
  receiveWrite: (token, data) => ipcRenderer.invoke('lumen:receive-write', { token, data }),
  receiveFinish: (token) => ipcRenderer.invoke('lumen:receive-finish', token),
  receiveDiscard: (token) => ipcRenderer.invoke('lumen:receive-discard', token),
  receiveSave: (id, token, name) => ipcRenderer.invoke('lumen:receive-save', { id, token, name }),
  openSaved: (path, kind) => ipcRenderer.invoke('lumen:open-saved', { path, kind }),
  onDownloadProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('lumen:download-progress', listener);
    return () => ipcRenderer.removeListener('lumen:download-progress', listener);
  },
  /* 主题偏好持久化到主进程，供下次启动的窗口底色使用（消除浅色启动闪烁） */
  setThemePreference: (theme) => ipcRenderer.send('lumen:set-theme-pref', theme),
  /* 开机自启（仅 macOS / Windows；Linux Electron 不支持登录项 API） */
  loginItemSupported: process.platform === 'darwin' || process.platform === 'win32',
  getLoginItem: () => ipcRenderer.invoke('lumen:get-login-item'),
  setLoginItem: (enabled) => ipcRenderer.invoke('lumen:set-login-item', enabled),
  /* 自绘标题栏的窗口控制（无边框窗口下由渲染进程绘制按钮） */
  focusWindow: () => ipcRenderer.send('lumen:window-focus'),
  window: {
    minimize: () => ipcRenderer.send('lumen:window-minimize'),
    toggleMaximize: () => ipcRenderer.send('lumen:window-toggle-maximize'),
    close: () => ipcRenderer.send('lumen:window-close'),
    isMaximized: () => ipcRenderer.invoke('lumen:window-is-maximized'),
    onMaximizedChange: (callback) => {
      const listener = (_event, maximized) => callback(Boolean(maximized));
      ipcRenderer.on('lumen:window-maximized', listener);
      return () => ipcRenderer.removeListener('lumen:window-maximized', listener);
    },
  },
});
