/** 运行时环境与端点推导 —— 本地服务端与 Cloudflare 版共用同一套逻辑 */

// 原生 App 的页面来自本地 WebView，服务端地址由用户设置，可随时修改。
export const IS_NATIVE_APP = import.meta.env.VITE_LUMEN_NATIVE_APP === 'true';
export const IS_DESKTOP_APP = !!window.lumenDesktop?.isDesktop;
export let DESKTOP_CONNECTION = IS_DESKTOP_APP ? window.lumenDesktop?.connection || null : null;
const SERVER_KEY = 'lumen-server-origin';

function desktopInviteOrigin(connection: LumenDesktopConnection): string | null {
  if (connection.mode === 'tailnet') return connection.tailnetOrigin;
  return connection.mode === 'lan' ? connection.lanOrigin : connection.cloudUrl;
}

export let ORIGIN = DESKTOP_CONNECTION
  ? DESKTOP_CONNECTION.mode === 'cloud' ? DESKTOP_CONNECTION.cloudUrl : DESKTOP_CONNECTION.localOrigin
  : IS_DESKTOP_APP ? 'https://glmd.de5.net'
  : IS_NATIVE_APP ? localStorage.getItem(SERVER_KEY) || import.meta.env.VITE_LUMEN_SERVER_URL || '' : location.origin;
export let INVITE_ORIGIN: string | null = DESKTOP_CONNECTION ? desktopInviteOrigin(DESKTOP_CONNECTION) : ORIGIN;

function normalizeServerOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请输入完整的服务器地址，例如 https://example.com');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入完整的服务器地址，例如 https://example.com');
  }
  return url.origin;
}

export function setServerOrigin(value: string): void {
  ORIGIN = normalizeServerOrigin(value);
  INVITE_ORIGIN = ORIGIN;
  localStorage.setItem(SERVER_KEY, ORIGIN);
}

function normalizeProxyOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请输入有效的代理地址，例如 http://127.0.0.1:7890');
  }
  const hostIsValid = /^[a-z0-9.-]+$/i.test(url.hostname) || /^\[[0-9a-f:.]+\]$/i.test(url.hostname);
  if (!['http:', 'https:', 'socks5:'].includes(url.protocol) || !hostIsValid ||
      url.username || url.password || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    throw new Error('代理地址需使用 HTTP、HTTPS 或 SOCKS5，且不包含账号密码或路径');
  }
  return `${url.protocol}//${url.host}`;
}

export async function setDesktopConnection(mode: LumenDesktopMode, cloudUrl: string, proxyMode: 'system' | 'direct' | 'custom', proxyUrl: string, forwardedPorts?: string, autoMapPorts?: boolean): Promise<void> {
  if (!window.lumenDesktop) throw new Error('桌面连接服务不可用');
  const info = await window.lumenDesktop.setConnection({
    mode,
    cloudUrl: mode === 'cloud' ? normalizeServerOrigin(cloudUrl) : cloudUrl,
    proxyMode,
    proxyUrl: mode === 'cloud' && proxyMode === 'custom' ? normalizeProxyOrigin(proxyUrl) : proxyUrl,
    forwardedPorts: forwardedPorts?.trim(),
    autoMapPorts,
  }).catch((error: Error) => {
    throw new Error(error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
  });
  DESKTOP_CONNECTION = info;
  ORIGIN = info.mode === 'cloud' ? info.cloudUrl : info.localOrigin;
  INVITE_ORIGIN = desktopInviteOrigin(info);
}

export function inviteUrl(room: string): string | null {
  return INVITE_ORIGIN ? `${INVITE_ORIGIN}/?room=${encodeURIComponent(room)}` : null;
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

/** 平台可读标签，与 icons.tsx 的 PlatformIcon 配对使用（替代 emoji，保证跨平台渲染一致） */
export const PLATFORM_LABEL: Record<string, string> = {
  ios: 'iOS',
  android: 'Android',
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  web: 'Web',
};

export const IS_TOUCH =
  typeof window !== 'undefined' &&
  (('ontouchstart' in window) || navigator.maxTouchPoints > 0);
