/// <reference types="vite/client" />

declare const __SOURCE_URL__: string;

interface ImportMetaEnv {
  readonly VITE_SENDSHUTTLE_SOURCE_URL?: string;
  readonly PROD: boolean;
  readonly DEV: boolean;
  readonly MODE: string;
  readonly VITE_SENDSHUTTLE_SERVER_URL?: string;
  readonly VITE_SENDSHUTTLE_NATIVE_APP?: string;
  readonly VITE_LUMEN_SERVER_URL?: string;
  readonly VITE_LUMEN_NATIVE_APP?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

type LumenDesktopMode = 'cloud' | 'lan' | 'tailnet';

interface LumenDesktopConnection {
  mode: LumenDesktopMode;
  cloudUrl: string;
  proxyMode: 'system' | 'direct' | 'custom';
  proxyUrl: string;
  forwardedPorts?: string;
  autoMapPorts?: boolean;
  autoSave?: boolean;
  nativeTransport?: boolean;
  nativeRtc?: boolean;
  nativeQuic?: boolean;
  nativeMesh?: import('./lib/mesh').MeshMode;
  meshAvailable?: boolean;
  tailscaleAuthorized?: boolean;
  downloadDir?: string;
  defaultDownloadDir?: string;
  webrtcUdpRange?: { min: number; max: number };
  localOrigin: string;
  lanOrigin: string | null;
  tailnetOrigin: string | null;
  tailnetAvailable?: boolean;
}

interface LumenRtcPortMapping {
  address: string;
  port: number;
  method: 'pcp' | 'nat-pmp';
}

interface LumenDownloadProgress {
  id: string;
  received: number;
  total: number;
}

interface Window {
  showDirectoryPicker?: (options: { mode: 'readwrite'; startIn: 'downloads' }) => Promise<FileSystemDirectoryHandle>;
  lumenDesktop?: {
    isDesktop: boolean;
    platform?: string;
    version?: string;
    openRoomSocket?: (origin: string, room: string) => Promise<string>;
    recordDiagnostic?: (name: string, fields: Record<string, string | number | boolean | undefined>) => void;
    connection: LumenDesktopConnection;
    setRoomEndpoint?: (endpoint: { origin: string; mode: LumenDesktopMode } | null) => Promise<void>;
    setConnection: (settings: { mode: LumenDesktopMode; cloudUrl: string; proxyMode: 'system' | 'direct' | 'custom'; proxyUrl: string; forwardedPorts?: string; autoMapPorts?: boolean; autoSave?: boolean; downloadDir?: string; nativeRtc?: boolean; nativeQuic?: boolean; nativeMesh?: import('./lib/mesh').MeshMode }) => Promise<LumenDesktopConnection>;
    transport?: import('./lib/nativeTransport').NativeBridge;
    pickDownloadDir?: () => Promise<string | null>;
    checkTailnet?: () => Promise<boolean>;
    mapRtcUdp?: (details: { owner: string; port: number; address?: string }) => Promise<LumenRtcPortMapping | null>;
    releaseRtcUdp?: (owner: string) => void;
    download: (details: { id: string; url: string; name: string; size: number }) => Promise<{ cancelled: boolean; path?: string }>;
    receiveStart: (details: { id: string; size: number; integrity?: boolean }) => Promise<string | { token: string; offset?: number; integrity?: boolean; prefixSha256?: string }>;
    receiveWrite: (token: string, data: ArrayBuffer) => Promise<void>;
    receiveRestart: (token: string) => Promise<void>;
    receiveFinish: (token: string, sha256?: string) => Promise<void>;
    receiveReady?: (token: string, name: string) => Promise<void>;
    receiveRecovered?: () => Promise<{ token: string; name: string; size: number }[]>;
    receiveDiscard: (token: string, keepPart?: boolean) => Promise<void>;
    receiveSave: (id: string, token: string, name: string, mode?: 'quick' | 'as') => Promise<{ cancelled: boolean; path?: string }>;
    openSaved?: (path: string, kind: 'file' | 'folder') => Promise<boolean>;
    nativeP2pStatus?: () => Promise<{ available: boolean; path?: string; version?: string }>;
    nativeP2pStunTest?: (stunServer?: string) => Promise<any>;
    nativeManualStart?: (role: 'offer' | 'answer', config?: unknown) => Promise<unknown>;
    nativeManualSubmit?: (code: string) => Promise<unknown>;
    nativeManualCancel?: () => Promise<unknown>;
    onNativeEvent?: (callback: (payload: any) => void) => () => void;
    onDownloadProgress: (callback: (progress: LumenDownloadProgress) => void) => () => void;
    setThemePreference?: (theme: 'dark' | 'light') => void;
    notify?: (title: string, body: string) => void | Promise<void>;
    loginItemSupported?: boolean;
    getLoginItem?: () => Promise<boolean>;
    setLoginItem?: (enabled: boolean) => Promise<boolean>;
    focusWindow?: () => void;
    /** 自绘无边框标题栏的窗口控制；仅桌面端存在 */
    window?: {
      minimize: () => void;
      toggleMaximize: () => void;
      close: () => void;
      isMaximized: () => Promise<boolean>;
      onMaximizedChange: (callback: (maximized: boolean) => void) => () => void;
    };
  };
}
