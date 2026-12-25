import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Capacitor 配置
 *
 * 使用步骤：
 *   1) VITE_SENDSHUTTLE_NATIVE_APP=true npm run build:web
 *   2) npx cap add android && npx cap add ios   (首次)
 *   3) npx cap sync                             (每次前端改动后)
 *   4) npx cap open android / npx cap open ios  (用 Android Studio / Xcode 编译)
 *
 * serverUrl 通过环境变量切换：
 *   - 不设置   → 使用打包内的 Web 资源（Android/iOS 本地 file://），需连局域网服务端
 *   - 设置     → 直接加载 Cloudflare Workers 部署地址（对外网用户最省事）
 */
const serverUrl = process.env.SENDSHUTTLE_SERVER_URL || process.env.LUMEN_SERVER_URL || undefined;

const config: CapacitorConfig = {
  appId: 'com.lumen.app',
  appName: 'SendShuttle 传梭',
  webDir: '../web/dist',
  ...(serverUrl ? { server: { url: serverUrl, cleartext: true } } : {}),
  ios: {
    contentInset: 'always',
    allowsLinkPreview: false,
  },
  android: {
    allowMixedContent: true,
    captureInput: true,
    backgroundColor: '#070c17',
  },
  plugins: {
    SplashScreen: {
      launchAutoHide: true,
      backgroundColor: '#070c17',
      showSpinner: false,
    },
    Keyboard: {
      resizeOnFullScreen: true,
    },
  },
};

export default config;
