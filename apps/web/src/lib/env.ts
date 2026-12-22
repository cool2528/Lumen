/** 运行时环境与端点推导 —— 本地服务端与 Cloudflare 版共用同一套逻辑 */
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification';

/**
 * Tauri 适配垫片：把 Tauri IPC 包装成与 Electron preload 完全相同的
 * `window.lumenDesktop` 接口，业务代码（useLumen/rtc/env）无需区分两种壳。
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
    receiveDiscard: (token: string, keepPart?: boolean) => call('receive_discard', { token, keepPart }),
    receiveSave: (id: string, token: string, name: string) => call('receive_save', { id, token, name }),
    transport: connection?.nativeTransport ? {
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
export const IS_NATIVE_APP = import.meta.env?.VITE_LUMEN_NATIVE_APP === 'true';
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

export async function setDesktopConnection(
  mode: LumenDesktopMode,
  cloudUrl: string,
  proxyMode: 'system' | 'direct' | 'custom',
  proxyUrl: string,
  forwardedPorts?: string,
  autoMapPorts?: boolean,
  autoSave?: boolean,
  downloadDir?: string,
  nativeRtc?: boolean,
  nativeQuic?: boolean,
): Promise<void> {
  if (!window.lumenDesktop) throw new Error('桌面连接服务不可用');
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
  }).catch((error: unknown) => {
    // Electron 拒绝值是 Error 对象，Tauri 是字符串——两种都归一成可读消息
    const message = typeof error === 'string'
      ? error
      : error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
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
