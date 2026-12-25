/** 运行时环境与端点推导 —— 本地服务端与 Cloudflare 版共用同一套逻辑 */
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { invitationUrl, isLoopback } from './invitation';
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification';

/**
 * Tauri 适配垫片：把 Tauri IPC 包装成与 Electron preload 完全相同的
 * `window.lumenDesktop` 接口，业务代码（useSendShuttle/rtc/env）无需区分两种壳。
 * 连接信息由主进程在建窗时通过 initialization_script 注入 __LUMEN_CONNECTION__，
 * 语义与 Electron preload 的同步注入一致。
 */
function installTauriShim(): void {
  const w = window as any;
  if (w.lumenDesktop || !('__TAURI_INTERNALS__' in w)) return;
  const connection = w.__LUMEN_CONNECTION__ || null;
  const platform: string = w.__LUMEN_PLATFORM__
    || (/mac/i.test(navigator.platform) ? 'darwin' : /win/i.test(navigator.platform) ? 'windows' : 'linux');
  const call = <T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);
  const focus = () => {
    const win = getCurrentWindow();
    void win.unminimize().catch(() => undefined)
      .then(() => win.show()).catch(() => undefined)
      .then(() => win.setFocus()).catch(() => undefined);
  };
  w.lumenDesktop = {
    isDesktop: true,
    platform,
    version: connection?.version,
    connection,
    recordDiagnostic: (name: string, fields: unknown) => {
      void call('diagnostic', { name, fields }).catch(() => undefined);
    },
    setConnection: (settings: unknown) => call('set_connection', { settings }),
    setRoomEndpoint: (endpoint: unknown) => call('set_room_endpoint', { endpoint }),
    openRoomSocket: (origin: string, room: string) => call<string>('open_room_socket', { origin, room }),
    mapRtcUdp: (details: unknown) => call('map_rtc_udp', details as Record<string, unknown>).catch(() => null),
    releaseRtcUdp: (owner: string) => {
      void call('release_rtc_udp', { owner }).catch(() => undefined);
    },
    checkTailnet: () => call<boolean>('check_tailnet'),
    download: (details: unknown) => call('download', details as Record<string, unknown>),
    receiveStart: (details: unknown) => call('receive_start', details as Record<string, unknown>),
    receiveWrite: (token: string, data: ArrayBuffer) => {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data as unknown as ArrayLike<number>);
      return invoke<void>('receive_write', bytes, { headers: { 'x-lumen-token': token } });
    },
    receiveRestart: (token: string) => call('receive_restart', { token }),
    receiveFinish: (token: string, sha256?: string) => call('receive_finish', { token, sha256 }),
    receiveReady: (token: string, name: string) => call('receive_ready', { token, name }),
    receiveRecovered: () => call('receive_recovered'),
    receiveDiscard: (token: string, keepPart?: boolean) => call('receive_discard', { token, keepPart }),
    receiveSave: (id: string, token: string, name: string, mode?: 'quick' | 'as') => call('receive_save', { id, token, name, mode }),
    transport: connection?.nativeTransport ? {
      tailnet: (action: 'login' | 'logout' | 'cancel') => call('native_tailnet', { action }),
      room: (enabled: boolean) => call('native_room', { enabled }),
      devices: (forget?: string) => call('native_devices', { forget }),
      command: (action: unknown) => call('native_transport', { action }),
      listen: (callback: (payload: unknown) => void) =>
        listen('lumen:transport', event => callback(event.payload)),
      listenFiles: (callback: (payload: unknown) => void) =>
        listen('lumen:files', event => callback(event.payload)),
      pick: () => call('native_pick'),
      read: (token: string, offset: number, length: number) => call('native_read', { token, offset, length }),
      stage: (token: string) => call('native_stage', { token }),
      upload: (file: File, signal: AbortSignal) => {
        const endpoint = new Channel<string>();
        endpoint.onmessage = url => {
          // slice 去除 MIME 类型，使用无需预检的单次 POST。命令在完整落盘后才返回令牌。
          void fetch(url, { method: 'POST', body: file.slice(), credentials: 'omit',
            redirect: 'error', referrerPolicy: 'no-referrer', signal }).catch(() => {
            // 断开和写入错误由同一条原生命令返回。
          });
        };
        return call('native_upload', { size: file.size, endpoint });
      },
    } : undefined,
    pickDownloadDir: () => call<string | null>('pick_download_dir'),
    openSaved: (path: string, kind: string) => call('open_saved', { path, kind }),
    nativeP2pStatus: () => call('native_p2p_status'),
    nativeP2pStunTest: (stunServer?: string) => call('native_p2p_stun_test', { stunServer }),
    nativeManualStart: (role: string, config?: unknown) => call('native_p2p_manual_start', { role, config }),
    nativeManualSubmit: (code: string) => call('native_p2p_manual_submit', { code }),
    nativeManualCancel: () => call('native_p2p_manual_cancel'),
    onNativeEvent: (callback: (payload: any) => void) => {
      let active = true;
      let unlisten: (() => void) | undefined;
      void listen('native://event', (event) => {
        if (active) callback(event.payload);
      }).then((u) => {
        if (active) unlisten = u;
        else u();
      }).catch(() => undefined);
      return () => {
        active = false;
        unlisten?.();
      };
    },
    onDownloadProgress: (callback: (progress: unknown) => void) => {
      let active = true;
      let unlisten: (() => void) | undefined;
      void listen('lumen:download-progress', (event) => {
        if (active) callback(event.payload);
      }).then((u) => {
        if (active) unlisten = u;
        else u();
      }).catch(() => undefined);
      return () => {
        active = false;
        unlisten?.();
      };
    },
    setThemePreference: (theme: string) => {
      void call('set_theme_pref', { theme }).catch(() => undefined);
    },
    loginItemSupported: true,
    getLoginItem: () => call<boolean>('get_login_item'),
    setLoginItem: (enabled: boolean) => call<boolean>('set_login_item', { enabled }),
    focusWindow: focus,
    notify: async (title: string, body: string) => {
      try {
        let granted = await isPermissionGranted();
        if (!granted) granted = (await requestPermission()) === 'granted';
        if (granted) sendNotification({ title, body, onClick: focus } as any);
      } catch {
        /* ignore */
      }
    },
    window: {
      minimize: () => { void getCurrentWindow().minimize().catch(() => undefined); },
      toggleMaximize: () => { void getCurrentWindow().toggleMaximize().catch(() => undefined); },
      close: () => { void getCurrentWindow().close().catch(() => undefined); },
      isMaximized: () => getCurrentWindow().isMaximized(),
      onMaximizedChange: (callback: (maximized: boolean) => void) => {
        let active = true;
        let unlisten: (() => void) | undefined;
        const win = getCurrentWindow();
        void win.onResized(async () => {
          if (!active) return;
          try {
            callback(await win.isMaximized());
          } catch {
            /* ignore */
          }
        }).then((u) => {
          if (active) unlisten = u;
          else u();
        }).catch(() => undefined);
        return () => {
          active = false;
          unlisten?.();
        };
      },
    },
  };
}

installTauriShim();

// 原生 App 的页面来自本地 WebView，服务端地址由用户设置，可随时修改。
export const IS_NATIVE_APP = (import.meta.env?.VITE_SENDSHUTTLE_NATIVE_APP ?? import.meta.env?.VITE_LUMEN_NATIVE_APP) === 'true';
export const IS_DESKTOP_APP = !!window.lumenDesktop?.isDesktop;
export let DESKTOP_CONNECTION = IS_DESKTOP_APP ? window.lumenDesktop?.connection || null : null;
const SERVER_KEY = 'lumen-server-origin';
const DEFAULT_SERVICE = 'https://glmd.de5.net';

function desktopInviteOrigin(connection: LumenDesktopConnection): string | null {
  if (connection.mode === 'tailnet') return connection.tailnetOrigin;
  return connection.mode === 'lan' ? connection.lanOrigin : connection.cloudUrl;
}

export let HOME_ORIGIN = DESKTOP_CONNECTION
  ? DESKTOP_CONNECTION.mode === 'cloud' ? DESKTOP_CONNECTION.cloudUrl : DESKTOP_CONNECTION.localOrigin
  : IS_DESKTOP_APP ? DEFAULT_SERVICE
  : IS_NATIVE_APP ? localStorage.getItem(SERVER_KEY) || import.meta.env.VITE_SENDSHUTTLE_SERVER_URL || import.meta.env.VITE_LUMEN_SERVER_URL || DEFAULT_SERVICE : location.origin;
export let ORIGIN = HOME_ORIGIN;
export let ROOM_MODE = DESKTOP_CONNECTION?.mode;
let homeInvite: string | null = DESKTOP_CONNECTION ? desktopInviteOrigin(DESKTOP_CONNECTION) : HOME_ORIGIN;
export let INVITE_ORIGIN = homeInvite;

export function visitingRoom() {
  return ORIGIN !== HOME_ORIGIN;
}

export function roomScope(mode = DESKTOP_CONNECTION?.mode) {
  if (visitingRoom()) return ORIGIN;
  if (mode === 'lan' || mode === 'tailnet') return mode;
  if (IS_NATIVE_APP || IS_DESKTOP_APP) {
    const server = DESKTOP_CONNECTION?.cloudUrl || HOME_ORIGIN;
    if (server !== DEFAULT_SERVICE) return server;
  }
  return '';
}

// 从本机浏览器开房时，扫码设备需要访问本机的局域网地址。
export function useLanInvite(info: { host?: string; urls?: string[] } | null) {
  if (IS_DESKTOP_APP || IS_NATIVE_APP || !isLoopback(location.hostname) ||
      info?.host !== '0.0.0.0' || !info.urls?.[0]) return;
  try {
    homeInvite = INVITE_ORIGIN = normalizeServerOrigin(info.urls[0]);
  } catch { /* 无效地址不参与邀请 */ }
}

function useHome() {
  ORIGIN = HOME_ORIGIN;
  ROOM_MODE = DESKTOP_CONNECTION?.mode;
  INVITE_ORIGIN = homeInvite;
}

let resetting: Promise<void> | undefined;
export function endRoomVisit() {
  if (!visitingRoom()) return;
  useHome();
  resetting = window.lumenDesktop?.setRoomEndpoint?.(null).catch(() => undefined);
}

/** 只有用户看过地址并点击加入后才联机。桌面壳始终加载内置页面。 */
export async function useRoomEndpoint(origin?: string) {
  await resetting;
  const setEndpoint = window.lumenDesktop?.setRoomEndpoint;
  if (!origin || origin === HOME_ORIGIN || origin === homeInvite) {
    await setEndpoint?.(null);
    useHome();
    return;
  }
  if (!IS_NATIVE_APP && !setEndpoint) throw new Error('请用浏览器打开此邀请链接');
  const server = normalizeServerOrigin(origin);
  if (isLoopback(new URL(server).hostname)) throw new Error('这是本机地址，请让对方重新复制邀请链接');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);
  let info;
  try {
    const response = await fetch(server + '/api/info', {
      redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal,
    });
    info = response.ok && await response.json();
  } catch {
    throw new Error('连不上邀请方。请确认对方仍在房间内，局域网邀请需要连上同一个 Wi-Fi。');
  } finally {
    window.clearTimeout(timer);
  }
  // 旧服务与新版均沿用同一协议标识，不依赖产品展示名。
  if (info?.app !== 'Lumen' || !['lan', 'cloud', 'tailnet'].includes(info.mode)) {
    throw new Error('无法识别此邀请，请让对方从房间里重新复制链接');
  }
  await setEndpoint?.({ origin: server, mode: info.mode });
  ORIGIN = INVITE_ORIGIN = server;
  ROOM_MODE = info.mode;
}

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
  const visiting = visitingRoom();
  HOME_ORIGIN = homeInvite = normalizeServerOrigin(value);
  if (!visiting) useHome();
  localStorage.setItem(SERVER_KEY, HOME_ORIGIN);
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

type DesktopSettings = Parameters<NonNullable<Window['lumenDesktop']>['setConnection']>[0];

export async function manageTailnet(action: 'login' | 'cancel' | 'logout') {
  const change = window.lumenDesktop?.transport?.tailnet;
  if (!change) throw new Error('当前版本不支持应用内授权');
  const status = await change(action);
  if (DESKTOP_CONNECTION) DESKTOP_CONNECTION.tailscaleAuthorized = status.authorized;
  return status;
}

export async function setDesktopConnection(settings: DesktopSettings): Promise<void> {
  if (!window.lumenDesktop) throw new Error('桌面连接服务不可用');
  const { mode, cloudUrl, proxyMode, proxyUrl, forwardedPorts, autoMapPorts, autoSave, downloadDir, nativeRtc, nativeQuic, nativeMesh } = settings;
  const info = await window.lumenDesktop.setConnection({
    mode,
    cloudUrl: mode === 'cloud' ? normalizeServerOrigin(cloudUrl) : cloudUrl,
    proxyMode,
    proxyUrl: mode === 'cloud' && proxyMode === 'custom' ? normalizeProxyOrigin(proxyUrl) : proxyUrl,
    forwardedPorts: forwardedPorts?.trim(),
    autoMapPorts,
    autoSave,
    downloadDir: downloadDir?.trim(),
    nativeRtc,
    nativeQuic,
    nativeMesh,
  }).catch((error: unknown) => {
    // Electron 拒绝值是 Error 对象，Tauri 是字符串——两种都归一成可读消息
    const message = typeof error === 'string'
      ? error
      : error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
  });
  const visiting = visitingRoom();
  DESKTOP_CONNECTION = info;
  HOME_ORIGIN = info.mode === 'cloud' ? info.cloudUrl : info.localOrigin;
  homeInvite = desktopInviteOrigin(info);
  if (!visiting) useHome();
}

export function inviteUrl(room: string): string | null {
  return room && INVITE_ORIGIN ? invitationUrl(INVITE_ORIGIN, room) : null;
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

/** 复制文本到剪贴板，非安全上下文（HTTP 局域网）自动降级为 execCommand */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      /* 降级 */
    }
  }
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  el.style.position = 'fixed';
  el.style.opacity = '0';
  document.body.appendChild(el);
  el.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(el);
  if (!ok) throw new Error('无法写入剪贴板，请手动复制');
}
