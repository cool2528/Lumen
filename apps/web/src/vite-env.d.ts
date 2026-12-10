/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly PROD: boolean;
  readonly DEV: boolean;
  readonly MODE: string;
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
  lumenDesktop?: {
    isDesktop: boolean;
    version?: string;
    recordDiagnostic?: (name: string, fields: Record<string, string | number | boolean | undefined>) => void;
    connection: LumenDesktopConnection;
    setConnection: (settings: { mode: LumenDesktopMode; cloudUrl: string; proxyMode: 'system' | 'direct' | 'custom'; proxyUrl: string; forwardedPorts?: string; autoMapPorts?: boolean }) => Promise<LumenDesktopConnection>;
    checkTailnet?: () => Promise<boolean>;
    mapRtcUdp?: (details: { owner: string; port: number; address?: string }) => Promise<LumenRtcPortMapping | null>;
    releaseRtcUdp?: (owner: string) => void;
    download: (details: { id: string; url: string; name: string; size: number }) => Promise<{ cancelled: boolean; path?: string }>;
    receiveStart: (details: { id: string; size: number }) => Promise<string>;
    receiveWrite: (token: string, data: ArrayBuffer) => Promise<void>;
    receiveFinish: (token: string) => Promise<void>;
    receiveDiscard: (token: string) => Promise<void>;
    receiveSave: (id: string, token: string, name: string) => Promise<{ cancelled: boolean; path?: string }>;
    onDownloadProgress: (callback: (progress: LumenDownloadProgress) => void) => () => void;
  };
}
