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

# 首次添加平台
npx cap add android
npx cap add ios

# 每次改前端后同步
npx cap sync

# 打开原生 IDE 编译
npx cap open android    # Android Studio
npx cap open ios        # Xcode（需 macOS）
```

## 两种连接模式

| 模式 | 配置 | 适用场景 |
|------|------|----------|
| **局域网模式** | 不设 `LUMEN_SERVER_URL` | 同一 WiFi 下，前端资源打包进 App，连接界面上显示的局域网服务端地址 |
| **云模式** | `export LUMEN_SERVER_URL=https://lumen.xxx.workers.dev` | 外网任意网络，直接加载已部署的 Workers 版本 |

## 注意事项

- Android 9+ 默认禁止明文 HTTP。若要连局域网 `http://192.168.x.x:8787`，需在 `android/app/src/main/AndroidManifest.xml` 的 `<application>` 上添加 `android:usesCleartextTraffic="true"`（配置中 `allowMixedContent: true` 会自动处理大部分情况）。
- iOS 需要在 `Info.plist` 配置 `NSAppTransportSecurity` 的 `NSAllowsArbitraryLoads`（开发/局域网调试用）；上架时建议切到 HTTPS。
- 相机拍照通过 `<input capture="environment">` 实现，无需额外插件。
