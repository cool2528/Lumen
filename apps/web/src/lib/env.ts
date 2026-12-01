/** 运行时环境与端点推导 —— 本地服务端与 Cloudflare 版共用同一套逻辑 */

export const IS_SECURE = location.protocol === 'https:';
export const ORIGIN = location.origin;

export function wsUrl(room: string): string {
  const proto = IS_SECURE ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws?room=${encodeURIComponent(room)}`;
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
