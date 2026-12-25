import { useCallback, useEffect, useRef, useState } from 'react';
import { DESKTOP_CONNECTION, IS_DESKTOP_APP, IS_NATIVE_APP, HOME_ORIGIN, setDesktopConnection, setServerOrigin } from './env';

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
  const [serverUrl, setServerUrl] = useState(DESKTOP_CONNECTION?.cloudUrl || HOME_ORIGIN);
  const [proxyMode, setProxyMode] = useState<'system' | 'direct' | 'custom'>(DESKTOP_CONNECTION?.proxyMode || 'system');
  const [proxyUrl, setProxyUrl] = useState(DESKTOP_CONNECTION?.proxyUrl || '');
  const [forwardedPorts, setForwardedPorts] = useState(DESKTOP_CONNECTION?.forwardedPorts || '');
  const [autoMapPorts, setAutoMapPorts] = useState(DESKTOP_CONNECTION?.autoMapPorts ?? true);
  const [autoSave, setAutoSave] = useState(DESKTOP_CONNECTION?.autoSave ?? false);
  const [nativeRtc, setNativeRtc] = useState(DESKTOP_CONNECTION?.nativeRtc ?? false);
  const [nativeMesh, setNativeMesh] = useState(DESKTOP_CONNECTION?.nativeMesh ?? 'auto');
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
    if (connectionMode !== 'tailnet' || !window.lumenDesktop?.checkTailnet) return;
    void refreshTailnet();
    window.addEventListener('focus', refreshTailnet);
    return () => {
      latestCheck.current++;
      window.removeEventListener('focus', refreshTailnet);
    };
  }, [connectionMode, refreshTailnet]);

  // 连接模式由入房页选择，弹窗里的编辑只有点击保存才生效。
  const resetEdits = () => {
    const saved = DESKTOP_CONNECTION;
    setServerUrl(saved?.cloudUrl || HOME_ORIGIN);
    setProxyMode(saved?.proxyMode || 'system');
    setProxyUrl(saved?.proxyUrl || '');
    setForwardedPorts(saved?.forwardedPorts || '');
    setAutoMapPorts(saved?.autoMapPorts ?? true);
    setAutoSave(saved?.autoSave ?? false);
    setNativeRtc(saved?.nativeRtc ?? false);
    setNativeQuic(saved?.nativeQuic ?? false);
    setNativeMesh(saved?.nativeMesh ?? 'auto');
    setDownloadDir(saved?.downloadDir || '');
  };

  const apply = async () => {
    if (IS_DESKTOP_APP) {
      await setDesktopConnection({ mode: connectionMode, cloudUrl: serverUrl, proxyMode, proxyUrl,
        forwardedPorts, autoMapPorts, autoSave, downloadDir, nativeRtc, nativeQuic, nativeMesh });
    } else if (IS_NATIVE_APP) {
      setServerOrigin(serverUrl);
    }
  };

  const restoreAutomatic = async () => {
    await setDesktopConnection({ ...DESKTOP_CONNECTION!, nativeRtc: true, nativeQuic: true, nativeMesh: 'auto' });
    resetEdits();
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
    nativeMesh, setNativeMesh,
    downloadDir, setDownloadDir,
    apply, resetEdits, restoreAutomatic,
  };
}

export type ConnectionSettings = ReturnType<typeof useConnectionSettings>;
