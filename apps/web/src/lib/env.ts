/** 运行时环境与端点推导 —— 本地服务端与 Cloudflare 版共用同一套逻辑 */

// 原生 App 的页面来自本地 WebView，服务端地址由用户设置，可随时修改。
export const IS_NATIVE_APP = import.meta.env.VITE_LUMEN_NATIVE_APP === 'true';
const SERVER_KEY = 'lumen-server-origin';
export let ORIGIN = IS_NATIVE_APP
  ? localStorage.getItem(SERVER_KEY) || import.meta.env.VITE_LUMEN_SERVER_URL || ''
  : location.origin;

export function setServerOrigin(value: string): void {
  const url = new URL(value.trim());
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入完整的服务器地址，例如 https://example.com');
  }
  ORIGIN = url.origin;
  localStorage.setItem(SERVER_KEY, ORIGIN);
}

export function wsUrl(room: string): string {
  const url = new URL(ORIGIN);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  url.searchParams.set('room', room);
  return url.toString();
}

export function fileUrl(path: string, inline = false): string {
  if (/^https?:\/\//i.test(path)) return path;
  return `${ORIGIN}${path}${inline ? (path.includes('?') ? '&' : '?') + 'inline=1' : ''}`;
}

/** 平台标识，服务端/对端据此显示图标 */
export function detectPlatform(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  if (/Macintosh/i.test(ua)) return 'macos';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Linux/i.test(ua)) return 'linux';
  return 'web';
}

export const PLATFORM_ICON: Record<string, string> = {
  ios: '📱',
  android: '📱',
  macos: '💻',
  windows: '🖥️',
  linux: '🐧',
  web: '🌐',
};

export const IS_TOUCH =
  typeof window !== 'undefined' &&
  (('ontouchstart' in window) || navigator.maxTouchPoints > 0);
