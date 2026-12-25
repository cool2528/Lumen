import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateIcons } from './generate-icons.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const android = path.join(root, 'apps/mobile/android/app');
const version = process.env.APP_VERSION;
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error('APP_VERSION 必须是有效的版本号');
}

const gradlePath = path.join(android, 'build.gradle');
const gradle = await readFile(gradlePath, 'utf8');
if (!/^\s*versionName\s+"[^"]+"/m.test(gradle)) throw new Error('找不到 Android versionName');
await writeFile(gradlePath, gradle.replace(/^(\s*versionName\s+)"[^"]+"/m, `$1"${version}"`));

const manifestPath = path.join(android, 'src/main/AndroidManifest.xml');
const manifest = await readFile(manifestPath, 'utf8');
if (!manifest.includes('<application')) throw new Error('找不到 Android application 配置');
if (!manifest.includes('android:usesCleartextTraffic=')) {
  await writeFile(manifestPath, manifest.replace('<application', '<application\n        android:usesCleartextTraffic="true"'));
}

await generateIcons('android');
const stylesPath = path.join(android, 'src/main/res/values/styles.xml');
const styles = await readFile(stylesPath, 'utf8');
await writeFile(stylesPath, styles.replace('<item name="android:background">@drawable/splash</item>',
  '<item name="windowSplashScreenBackground">@color/ic_launcher_background</item>\n' +
  '        <item name="windowSplashScreenAnimatedIcon">@mipmap/ic_launcher</item>'));
