/** 仅暴露连接设置和受限的文件收发能力。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lumenDesktop', {
  platform: process.platform,
  version: process.env.npm_package_version || '1.0.0',
  isDesktop: true,
  connection: ipcRenderer.sendSync('lumen:get-connection'),
  setConnection: (settings) => ipcRenderer.invoke('lumen:set-connection', settings),
  download: (details) => ipcRenderer.invoke('lumen:download', details),
  receiveStart: (details) => ipcRenderer.invoke('lumen:receive-start', details),
  receiveWrite: (token, data) => ipcRenderer.invoke('lumen:receive-write', { token, data }),
  receiveFinish: (token) => ipcRenderer.invoke('lumen:receive-finish', token),
  receiveDiscard: (token) => ipcRenderer.invoke('lumen:receive-discard', token),
  receiveSave: (id, token, name) => ipcRenderer.invoke('lumen:receive-save', { id, token, name }),
  onDownloadProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('lumen:download-progress', listener);
    return () => ipcRenderer.removeListener('lumen:download-progress', listener);
  },
});
