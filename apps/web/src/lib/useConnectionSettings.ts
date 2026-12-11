import { useEffect, useState } from 'react';
import { DESKTOP_CONNECTION, IS_DESKTOP_APP, IS_NATIVE_APP, ORIGIN, setDesktopConnection, setServerOrigin } from './env';

/**
 * 连接相关设置状态（模式 / 服务器地址 / 代理 / P2P 端口），入场页与设置中心共用一份逻辑。
 * 桌面端以主进程持久化的 DESKTOP_CONNECTION 为初始值；apply() 落盘并刷新 ORIGIN。
 */
export function useConnectionSettings() {
  const [connectionMode, setConnectionMode] = useState<LumenDesktopMode>(DESKTOP_CONNECTION?.mode || 'cloud');
  const [tailnetAvailable, setTailnetAvailable] = useState(DESKTOP_CONNECTION?.tailnetAvailable ?? false);
  const [serverUrl, setServerUrl] = useState(DESKTOP_CONNECTION?.cloudUrl || ORIGIN);
  const [proxyMode, setProxyMode] = useState<'system' | 'direct' | 'custom'>(DESKTOP_CONNECTION?.proxyMode || 'system');
  const [proxyUrl, setProxyUrl] = useState(DESKTOP_CONNECTION?.proxyUrl || '');
  const [forwardedPorts, setForwardedPorts] = useState(DESKTOP_CONNECTION?.forwardedPorts || '');
  const [autoMapPorts, setAutoMapPorts] = useState(DESKTOP_CONNECTION?.autoMapPorts ?? true);
  const [autoSave, setAutoSave] = useState(DESKTOP_CONNECTION?.autoSave ?? false);
  const [downloadDir, setDownloadDir] = useState(DESKTOP_CONNECTION?.downloadDir || '');

  useEffect(() => {
    const checkTailnet = window.lumenDesktop?.checkTailnet;
    if (!checkTailnet) return;
    let latestRequest = 0;
    const refresh = async () => {
      const request = ++latestRequest;
      const available = await checkTailnet().catch(() => null);
      if (request === latestRequest && available !== null) setTailnetAvailable(available);
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      latestRequest++;
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const apply = async () => {
    if (IS_DESKTOP_APP) {
      await setDesktopConnection(connectionMode, serverUrl, proxyMode, proxyUrl, forwardedPorts, autoMapPorts, autoSave, downloadDir);
    } else if (IS_NATIVE_APP) {
      setServerOrigin(serverUrl);
    }
  };

  return {
    connectionMode, setConnectionMode,
    tailnetAvailable,
    serverUrl, setServerUrl,
    proxyMode, setProxyMode,
    proxyUrl, setProxyUrl,
    forwardedPorts, setForwardedPorts,
    autoMapPorts, setAutoMapPorts,
    autoSave, setAutoSave,
    downloadDir, setDownloadDir,
    apply,
  };
}

export type ConnectionSettings = ReturnType<typeof useConnectionSettings>;
