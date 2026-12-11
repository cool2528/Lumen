/** Release 版本注入：把 APP_VERSION 同步到桌面端 package.json / tauri.conf.json / Cargo.toml（避免 workflow 内联引号的跨平台问题）。 */
import fs from 'node:fs';

const version = process.env.APP_VERSION;
if (!version) {
  console.error('APP_VERSION is required');
  process.exit(1);
}

for (const p of ['apps/desktop/package.json', 'apps/desktop/src-tauri/tauri.conf.json']) {
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  j.version = version;
  fs.writeFileSync(p, `${JSON.stringify(j, null, 2)}\n`);
}

const cargoPath = 'apps/desktop/src-tauri/Cargo.toml';
const cargo = fs.readFileSync(cargoPath, 'utf8');
const updated = cargo.replace(/^version\s*=\s*".*"$/m, `version = "${version}"`);
fs.writeFileSync(cargoPath, updated);
console.log(`version set to ${version}`);
