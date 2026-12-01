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

interface LumenDesktopConnection {
  mode: 'cloud' | 'lan';
  cloudUrl: string;
  proxyMode: 'system' | 'direct' | 'custom';
  proxyUrl: string;
  localOrigin: string;
  lanOrigin: string | null;
}

interface Window {
  lumenDesktop?: {
    isDesktop: boolean;
    connection: LumenDesktopConnection;
    setConnection: (settings: { mode: 'cloud' | 'lan'; cloudUrl: string; proxyMode: 'system' | 'direct' | 'custom'; proxyUrl: string }) => Promise<LumenDesktopConnection>;
  };
}
