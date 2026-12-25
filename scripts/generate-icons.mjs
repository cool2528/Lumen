// 从 PWA 的主图标生成各平台资源，沿用桌面构建已有的 Tauri CLI。
import { execFileSync } from 'node:child_process';
import { cp, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'apps/web/public/icon.svg');
const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));

export async function generateIcons(platform) {
  const svg = await readFile(source, 'utf8');
  const scale = (text, factor) => text.replace('<g fill', `<g transform="translate(256 256) scale(${factor}) translate(-256 -256)" fill`);
  const work = await mkdtemp(path.join(tmpdir(), 'sendshuttle-icons-'));
  const generate = (input, ...args) => execFileSync(process.execPath,
    [cli, 'icon', input, '-o', work, ...args], { cwd: work });
  try {
    if (platform === 'android') {
      const res = path.join(root, 'apps/mobile/android/app/src/main/res');
      // 自适应图标的前景落在 108 dp 画布中央的 66 dp 安全区。
      await writeFile(path.join(work, 'foreground.svg'), scale(svg.replace(/<rect [^>]+\/>/, ''), .68));
      await writeFile(path.join(work, 'icons.json'), JSON.stringify({
        default: source, bg_color: '#0a1020', android_fg: 'foreground.svg',
      }));
      generate('icons.json');
      await cp(path.join(work, 'android'), res, { recursive: true });
      const adaptive = path.join(res, 'mipmap-anydpi-v26');
      await copyFile(path.join(adaptive, 'ic_launcher.xml'), path.join(adaptive, 'ic_launcher_round.xml'));
    } else if (platform === 'ios') {
      generate(source, '--ios-color', '#0a1020');
      await copyFile(path.join(work, 'ios/AppIcon-512@2x.png'),
        path.join(root, 'apps/mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'));
    } else if (platform === 'desktop') {
      const dest = path.join(root, 'apps/desktop/src-tauri/icons');
      generate(source);
      for (const file of ['icon.png', 'icon.ico', 'icon.icns']) {
        await copyFile(path.join(work, file), path.join(dest, file));
      }
      const tray = svg.replace(/  <defs>[\s\S]*?<g fill/, '  <g fill').replaceAll('url(#route)', '#000');
      await writeFile(path.join(work, 'tray.svg'), scale(tray, 1.2));
      generate('tray.svg', '--png', '44');
      await copyFile(path.join(work, '44x44.png'), path.join(dest, 'tray-template.png'));
      await writeFile(path.join(root, 'apps/web/public/icon-maskable.svg'), scale(svg.replace(' rx="116"', ''), .82));
    } else {
      throw new Error('支持的平台为 desktop、android 和 ios');
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await generateIcons(process.argv[2] ?? 'desktop');
}
