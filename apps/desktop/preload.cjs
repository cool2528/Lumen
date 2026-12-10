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
  onDownloadProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('lumen:download-progress', listener);
    return () => ipcRenderer.removeListener('lumen:download-progress', listener);
  },
});
