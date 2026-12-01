/** Electron 预加载脚本：只暴露最小只读接口，不开放 Node 能力给渲染层 */
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('lumenDesktop', {
  platform: process.platform,
  version: process.env.npm_package_version || '1.0.0',
  isDesktop: true,
});
