# Lumen 流明 · 原生移动端（Android / iOS）

PWA 已经可以在手机浏览器里「添加到主屏幕」使用。这个目录提供 **Capacitor 原生壳**，用于：
- 发布到应用商店
- 拿到原生分享面板（`navigator.share` / Share Target）
- 系统级推送（后续接入）

## 快速开始

```bash
# 根目录执行
npm install
npm run build:web
cd apps/mobile

# 首次添加平台
npx cap add android
npx cap add ios

# 每次改前端后同步
npx cap sync

# 打开原生 IDE 编译
npx cap open android    # Android Studio
npx cap open ios        # Xcode（需 macOS）
```

## 服务器地址

原生 App 把前端资源打包在本地，并在入房界面提供可修改的服务器地址。构建时可设置默认地址：

```bash
VITE_LUMEN_NATIVE_APP=true VITE_LUMEN_SERVER_URL=https://your-domain.example npm run build:web
cd apps/mobile
npx cap sync android
```

GitHub Actions 使用 `LUMEN_SERVER_URL` 仓库变量作为默认值；未配置时使用 `https://glmd.de5.net`。Android 构建产物是调试签名的 APK，签名不会在不同构建间保持一致。

## 注意事项

- Android 9+ 默认禁止明文 HTTP。若要连局域网 `http://192.168.x.x:8787`，需在 `android/app/src/main/AndroidManifest.xml` 的 `<application>` 上添加 `android:usesCleartextTraffic="true"`（配置中 `allowMixedContent: true` 会自动处理大部分情况）。
- iOS 需要在 `Info.plist` 配置 `NSAppTransportSecurity` 的 `NSAllowsArbitraryLoads`（开发/局域网调试用）；上架时建议切到 HTTPS。
- 相机拍照通过 `<input capture="environment">` 实现，无需额外插件。
