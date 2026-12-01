/** 仅暴露连接设置，不向渲染层开放 Node 能力。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lumenDesktop', {
  platform: process.platform,
  version: process.env.npm_package_version || '1.0.0',
  isDesktop: true,
  connection: ipcRenderer.sendSync('lumen:get-connection'),
  setConnection: (settings) => ipcRenderer.invoke('lumen:set-connection', settings),
});
