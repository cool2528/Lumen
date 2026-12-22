import { useCallback, useEffect, useRef, useState } from 'react';
import { DESKTOP_CONNECTION, IS_DESKTOP_APP, IS_NATIVE_APP, ORIGIN, setDesktopConnection, setServerOrigin } from './env';

/**
 * 连接相关设置状态（模式 / 服务器地址 / 代理 / P2P 端口），入场页与设置中心共用一份逻辑。
 * 桌面端以主进程持久化的 DESKTOP_CONNECTION 为初始值；apply() 落盘并刷新 ORIGIN。
 */
export function useConnectionSettings() {
  const [connectionMode, setConnectionMode] = useState<LumenDesktopMode>(DESKTOP_CONNECTION?.mode || 'cloud');
  const [tailnetAvailable, setTailnetAvailable] = useState(DESKTOP_CONNECTION?.tailnetAvailable ?? false);
  const [checkingTailnet, setCheckingTailnet] = useState(false);
  const [tailnetError, setTailnetError] = useState(false);
  const latestCheck = useRef(0);
  const [serverUrl, setServerUrl] = useState(DESKTOP_CONNECTION?.cloudUrl || ORIGIN);
  const [proxyMode, setProxyMode] = useState<'system' | 'direct' | 'custom'>(DESKTOP_CONNECTION?.proxyMode || 'system');
  const [proxyUrl, setProxyUrl] = useState(DESKTOP_CONNECTION?.proxyUrl || '');
  const [forwardedPorts, setForwardedPorts] = useState(DESKTOP_CONNECTION?.forwardedPorts || '');
  const [autoMapPorts, setAutoMapPorts] = useState(DESKTOP_CONNECTION?.autoMapPorts ?? true);
  const [autoSave, setAutoSave] = useState(DESKTOP_CONNECTION?.autoSave ?? false);
  const [nativeRtc, setNativeRtc] = useState(DESKTOP_CONNECTION?.nativeRtc ?? false);
  const [nativeQuic, setNativeQuic] = useState(DESKTOP_CONNECTION?.nativeQuic ?? false);
  const [downloadDir, setDownloadDir] = useState(DESKTOP_CONNECTION?.downloadDir || '');

  const refreshTailnet = useCallback(async () => {
    const checkTailnet = window.lumenDesktop?.checkTailnet;
    if (!checkTailnet) return;
    const request = ++latestCheck.current;
    setCheckingTailnet(true);
    const available = await checkTailnet().catch(() => null);
    if (request !== latestCheck.current) return;
    setCheckingTailnet(false);
    setTailnetError(available === null);
    setTailnetAvailable(available === true);
  }, []);

  useEffect(() => {
    if (!window.lumenDesktop?.checkTailnet) return;
    void refreshTailnet();
    window.addEventListener('focus', refreshTailnet);
    return () => {
      latestCheck.current++;
      window.removeEventListener('focus', refreshTailnet);
    };
  }, [refreshTailnet]);

  const apply = async () => {
    if (IS_DESKTOP_APP) {
      await setDesktopConnection(connectionMode, serverUrl, proxyMode, proxyUrl, forwardedPorts, autoMapPorts, autoSave, downloadDir, nativeRtc, nativeQuic);
    } else if (IS_NATIVE_APP) {
      setServerOrigin(serverUrl);
    }
  };

  return {
    connectionMode, setConnectionMode,
    tailnetAvailable, checkingTailnet, tailnetError, refreshTailnet,
    serverUrl, setServerUrl,
    proxyMode, setProxyMode,
    proxyUrl, setProxyUrl,
    forwardedPorts, setForwardedPorts,
    autoMapPorts, setAutoMapPorts,
    autoSave, setAutoSave,
    nativeRtc, setNativeRtc,
    nativeQuic, setNativeQuic,
    downloadDir, setDownloadDir,
    apply,
  };
}

export type ConnectionSettings = ReturnType<typeof useConnectionSettings>;
