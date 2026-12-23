/** 将发布版本同步到桌面端配置及 Cargo 锁文件，原生版使用 --locked 构建。 */
import fs from 'node:fs';

const version = process.env.APP_VERSION;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version ?? '')) {
  console.error('APP_VERSION 必须是有效的发布版本号');
  process.exit(1);
}

for (const p of ['apps/desktop/package.json', 'apps/desktop/src-tauri/tauri.conf.json']) {
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  j.version = version;
  fs.writeFileSync(p, `${JSON.stringify(j, null, 2)}\n`);
}

for (const name of ['Cargo.toml', 'Cargo.lock']) {
  const file = `apps/desktop/src-tauri/${name}`;
  const text = fs.readFileSync(file, 'utf8');
  const entry = /^(name = "lumen-desktop"\r?\nversion = )"[^"]+"/m;
  if (!entry.test(text)) throw new Error(`未找到 ${name} 中的 lumen-desktop 版本`);
  fs.writeFileSync(file, text.replace(entry, `$1"${version}"`));
}
console.log(`version set to ${version}`);
