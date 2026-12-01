// 使用隔离的数据目录启动真实桌面主进程，避免测试影响用户的设置和文件。
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app } = require('electron');

if (!process.env.LUMEN_TEST_PROFILE) throw new Error('LUMEN_TEST_PROFILE is required');
app.setPath('userData', process.env.LUMEN_TEST_PROFILE);
import(pathToFileURL(path.resolve(__dirname, '../apps/desktop/main.mjs')).href).catch((err) => {
  console.error(err);
  app.exit(1);
});
