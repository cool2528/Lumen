import { useEffect, useState } from 'react';
import { DESKTOP_CONNECTION, IS_DESKTOP_APP, IS_NATIVE_APP, HOME_ORIGIN, manageTailnet } from '../lib/env';
import type { MeshMode } from '../lib/mesh';
import { getSoundOn, setSoundOn } from '../lib/session';
import { downloadBrowserDiagnostics } from '../lib/diagnostics';
import type { ConnectionSettings } from '../lib/useConnectionSettings';
import type { TrustedDevice } from '../lib/nativeTransport';
import type { Theme } from '../lib/theme';
import { IconMoon, IconSun, IconX } from './icons';
import ServiceLink from './ServiceLink';
import licenseText from '../../../../LICENSE?raw';

type Props = {
  settings: ConnectionSettings;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  /** 房间内打开时修改连接设置需要返回入场页重连 */
  inRoom?: boolean;
  beforeLeave?: (apply: () => void) => void;
  /** 连接设置保存成功后的回调（房间内用于断开返回入场页） */
  onApplied?: () => void;
  onClose: () => void;
};

/**
 * 设置中心：外观 / 连接 / 代理 / P2P 端口 / 提示音统一在此编辑。
 * 外观与提示音即时生效；连接类设置点「保存」后由调用方决定重连时机。
 * 关闭时丢弃未保存的连接设置，避免下次入房误用。
 */
export default function SettingsSheet({ settings, theme, onThemeChange, inRoom, beforeLeave, onApplied, onClose }: Props) {
  const [sound, setSound] = useState(() => getSoundOn());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loginItem, setLoginItem] = useState<boolean | null>(null);
  const [loginError, setLoginError] = useState('');
  const [devices, setDevices] = useState<TrustedDevice[]>([]);
  const [authorized, setAuthorized] = useState(!!DESKTOP_CONNECTION?.tailscaleAuthorized);
  const [authorizing, setAuthorizing] = useState<'login' | 'logout'>();
  const [accountMessage, setAccountMessage] = useState('');
  const deviceList = window.lumenDesktop?.transport?.devices;
  const showLoginItem = IS_DESKTOP_APP && Boolean(window.lumenDesktop?.loginItemSupported);
  const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

  useEffect(() => {
    if (deviceList) void deviceList().then(setDevices).catch(() => setError('读取可信设备失败'));
  }, [deviceList]);

  useEffect(() => {
    if (!showLoginItem) return;
    void window.lumenDesktop?.getLoginItem?.()
      .then((v) => setLoginItem(v))
      .catch(() => setLoginItem(false));
  }, [showLoginItem]);

  const toggleLoginItem = async (enabled: boolean) => {
    setLoginItem(enabled);
    setLoginError('');
    try {
      const value = await window.lumenDesktop?.setLoginItem?.(enabled);
      if (value != null) setLoginItem(value);
    } catch (err) {
      setLoginItem(!enabled);
      const message = err instanceof Error ? err.message : '设置失败';
      setLoginError(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    }
  };

  const s = settings;
  const automatic = s.nativeRtc && s.nativeQuic && s.nativeMesh === 'auto';
  const account = async () => {
    if (authorizing === 'login') {
      await manageTailnet('cancel').catch(() => setAccountMessage('未能取消授权，请稍后重试'));
      return;
    }
    const action = authorized ? 'logout' : 'login';
    setAccountMessage('');
    setAuthorizing(action);
    try {
      const status = await manageTailnet(action);
      setAuthorized(status.authorized);
      setAccountMessage(status.warning ?? (status.authorized ? '已授权，下次入房自动使用。' : '已移除本机授权。'));
      if (!status.authorized && s.nativeMesh === 'tailscale') s.setNativeMesh('auto');
    } catch (err) {
      setAccountMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthorizing(undefined);
    }
  };
  const showServerField = IS_NATIVE_APP || (IS_DESKTOP_APP && s.connectionMode === 'cloud');
  const showDesktopCloud = IS_DESKTOP_APP && s.connectionMode === 'cloud';
  const showPortField = showDesktopCloud && Boolean(DESKTOP_CONNECTION?.webrtcUdpRange);
  const hasConnectionFields = showServerField || showDesktopCloud || showPortField;
  const prev = DESKTOP_CONNECTION;
  const connectionChanged = prev
    ? prev.mode !== s.connectionMode
      || prev.cloudUrl !== s.serverUrl.trim()
      || prev.proxyMode !== s.proxyMode
      || prev.proxyUrl !== s.proxyUrl.trim()
      || (prev.forwardedPorts || '') !== s.forwardedPorts.trim()
      || (prev.autoMapPorts ?? true) !== s.autoMapPorts
      || (prev.nativeRtc ?? false) !== s.nativeRtc
      || (prev.nativeQuic ?? false) !== s.nativeQuic
      || (prev.nativeMesh ?? 'auto') !== s.nativeMesh
    : IS_NATIVE_APP && s.serverUrl.trim() !== HOME_ORIGIN;
  const leaveOnSave = inRoom && connectionChanged;

  const close = () => {
    if (busy) return;
    if (authorizing === 'login') void manageTailnet('cancel').catch(() => {});
    s.resetEdits();
    onClose();
  };

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await s.apply();
      if (connectionChanged) onApplied?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法保存设置');
      setBusy(false);
    }
  };

  const pickDownloadDir = async () => {
    try {
      const picked = await window.lumenDesktop?.pickDownloadDir?.();
      if (picked) s.setDownloadDir(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法选择下载目录');
    }
  };

  return (
    <div className="sheet-mask" onClick={close}>
      <div className="sheet settings-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="设置">
        <div className="sheet-grab" />
        <button className="sheet-close" onClick={close} disabled={busy} aria-label="关闭">
          <IconX />
        </button>

        <h2>设置</h2>
        <p className="sheet-sub">外观和提示音立即生效</p>

        <div className="set-body">
          <section className="set-section">
            <h3>外观</h3>
            <div className="seg-control" role="group" aria-label="外观主题">
              <button type="button" className={theme === 'dark' ? 'active' : ''} onClick={() => onThemeChange('dark')} aria-pressed={theme === 'dark'}>
                <IconMoon width={15} height={15} /> 深色
              </button>
              <button type="button" className={theme === 'light' ? 'active' : ''} onClick={() => onThemeChange('light')} aria-pressed={theme === 'light'}>
                <IconSun width={15} height={15} /> 浅色
              </button>
            </div>
          </section>

          <section className="set-section">
            <h3>提示音</h3>
            <label className="set-switch-row">
              <span>新消息提示音<small>来消息、文件传完时响一声</small></span>
              <span className="switch">
                <input
                  type="checkbox"
                  checked={sound}
                  onChange={(e) => {
                    setSound(e.target.checked);
                    setSoundOn(e.target.checked);
                  }}
                />
              </span>
            </label>
          </section>

          {inRoom && IS_DESKTOP_APP && s.connectionMode === 'tailnet' && (
            <section className="set-section">
              <h3>Tailscale 跨网传输</h3>
              <div className="tailnet-guide">
                <span>{s.checkingTailnet ? '正在检测本机地址…' : s.tailnetAvailable ? '已检测到本机 Tailscale 地址。' : '尚未检测到本机 Tailscale 地址。'}
                  同一 Tailnet 的设备可通过邀请链接加入。</span>
                <div><button type="button" className="link-btn" disabled={s.checkingTailnet} onClick={() => void s.refreshTailnet()}>重新检测</button></div>
              </div>
            </section>
          )}

          {inRoom && !IS_DESKTOP_APP && !IS_NATIVE_APP && (
            <section className="set-section">
              <h3>连接与传输诊断</h3>
              <button type="button" className="btn ghost" onClick={downloadBrowserDiagnostics}>导出诊断日志</button>
              <p className="field-hint">仅保留本页最近的连接与传输记录，刷新前请先导出。日志不含聊天内容、文件内容和 TURN 密码。</p>
            </section>
          )}

          {showLoginItem && (
            <section className="set-section">
              <h3>开机自启</h3>
              <label className="set-switch-row">
                <span>登录时启动 SendShuttle<small>启动后隐藏到托盘常驻，随时点托盘图标打开</small></span>
                <span className="switch">
                  <input
                    type="checkbox"
                    checked={loginItem ?? false}
                    disabled={loginItem == null}
                    onChange={(e) => void toggleLoginItem(e.target.checked)}
                  />
                </span>
              </label>
              {loginError && <p className="set-inline-error">{loginError}</p>}
            </section>
          )}

          {hasConnectionFields && <details className="settings-more">
            <summary>高级网络设置</summary>
            <fieldset className="set-fieldset" disabled={busy}>
              {showServerField && (
                <section className="set-section">
                  <h3>服务器地址</h3>
                  <label className="field">
                    <input
                      className="input"
                      type="url"
                      value={s.serverUrl}
                      onChange={(e) => { s.setServerUrl(e.target.value); setError(''); }}
                      placeholder="https://example.com"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      required
                    />
                    <span className="field-hint">输入可访问的 SendShuttle 服务地址，之后可随时修改</span>
                  </label>
                </section>
              )}

              {showDesktopCloud && (
                <section className="set-section">
                  <h3>代理</h3>
                  <div className="proxy-fields set-proxy-fields">
                    <label className="field">
                      <span className="field-label">代理方式</span>
                      <select className="input" value={s.proxyMode} onChange={(e) => { s.setProxyMode(e.target.value as typeof s.proxyMode); setError(''); }}>
                        <option value="system">跟随系统设置</option>
                        <option value="custom">自定义代理</option>
                        <option value="direct">不使用代理</option>
                      </select>
                    </label>
                    {s.proxyMode === 'custom' && (
                      <label className="field">
                        <span className="field-label">代理地址</span>
                        <input
                          className="input"
                          type="text"
                          value={s.proxyUrl}
                          onChange={(e) => { s.setProxyUrl(e.target.value); setError(''); }}
                          placeholder="http://127.0.0.1:7890"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                        />
                        <span className="field-hint">支持 HTTP、HTTPS 和 SOCKS5，不支持账号密码</span>
                      </label>
                    )}
                    <span className="field-hint">
                      {isTauri
                        ? '代理用于云端聊天和文件转发，P2P 直连不走代理。自定义代理在 Windows 上重启应用后由浏览器层生效，macOS/Linux 跟随系统代理；文件中转下载走应用内代理。'
                        : '代理用于云端聊天和文件转发。P2P 直连使用设备的网络。'}
                    </span>
                  </div>
                </section>
              )}

              {showPortField && (
                <section className="set-section">
                  <h3>WebRTC 直连端口</h3>
                  <div className="proxy-fields set-proxy-fields">
                    <label className="field">
                      <span className="field-label">已转发的 UDP 端口</span>
                      <input
                        className="input"
                        value={s.forwardedPorts}
                        placeholder="例如 48200-48215"
                        onChange={(e) => { s.setForwardedPorts(e.target.value); setError(''); }}
                      />
                    </label>
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={s.autoMapPorts}
                        disabled={Boolean(s.forwardedPorts.trim())}
                        onChange={(e) => s.setAutoMapPorts(e.target.checked)}
                      />
                      <span>自动请求路由器映射</span>
                    </label>
                    <span className="field-hint">
                      {isTauri && !s.nativeRtc
                        ? '系统 WebView 使用实际候选端口申请临时映射，无法限定手动端口范围。'
                        : '直连尚未建立时，SendShuttle 会尝试通过 PCP 或 NAT-PMP 临时映射 UDP 端口。已有手动转发的端口也可以填入上方。'}
                      {s.nativeQuic && ' QUIC 使用独立的 UDP 端口。'}
                    </span>
                  </div>
                </section>
              )}
            </fieldset>
          </details>}

          {DESKTOP_CONNECTION?.nativeTransport && (
            <section className="set-section">
              <h3>文件传输</h3>
              <div className="engine-presets" role="group" aria-label="直连协议预设">
                <button type="button" aria-pressed={automatic}
                  onClick={() => { s.setNativeRtc(true); s.setNativeQuic(true); s.setNativeMesh('auto'); }}>自动选择</button>
                <button type="button" aria-pressed={!s.nativeRtc && !s.nativeQuic}
                  onClick={() => { s.setNativeRtc(false); s.setNativeQuic(false); }}>系统兼容模式</button>
              </div>
              <p className="field-hint">{automatic
                ? '电脑之间优先直传，连接不上时自动尝试双方都支持的线路。手机浏览器也能接收。拒绝配对后会停止发送。'
                : s.nativeRtc || s.nativeQuic ? '正在使用自定义协议。选择「自动选择」可恢复推荐设置。' : '使用系统自带的 WebView 传输文件。'}</p>
              {!s.nativeRtc && typeof RTCPeerConnection === 'undefined' &&
                <p className="set-inline-error">当前系统无法与网页直传，请选择「自动选择」。</p>}
              <details className="settings-more">
                <summary>自定义直连协议</summary>
                <label className="set-switch-row">
                  <span>原生 WebRTC<small>与网页和旧客户端互传，文件在桌面端分块读写。</small></span>
                  <span className="switch">
                    <input type="checkbox" checked={s.nativeRtc} onChange={e => s.setNativeRtc(e.target.checked)} />
                  </span>
                </label>
                <label className="set-switch-row">
                  <span>NativeP2P QUIC<small>两端都开启时优先使用。发送前请通过独立渠道核对六位安全码。</small></span>
                  <span className="switch">
                    <input type="checkbox" checked={s.nativeQuic} onChange={e => s.setNativeQuic(e.target.checked)} />
                  </span>
                </label>
                {DESKTOP_CONNECTION.meshAvailable && (
                  <div className="mesh-settings">
                    <label className="set-switch-row">
                      <span>应用内组网<small>只传本应用的文件，无需安装客户端或虚拟网卡。</small></span>
                      <select aria-label="应用内组网" disabled={!s.nativeRtc && !s.nativeQuic} value={s.nativeMesh}
                        onChange={e => s.setNativeMesh(e.target.value as MeshMode)}>
                        <option value="auto">自动选择</option>
                        <option value="easytier">优先 EasyTier</option>
                        <option value="tailscale" disabled={!authorized || !showDesktopCloud}>优先 Tailscale</option>
                        {showDesktopCloud && <option value="akkio">优先 Akkio 公共中转</option>}
                        <option value="off">关闭组网</option>
                      </select>
                    </label>
                    <p className="field-hint">{s.nativeMesh === 'akkio'
                      ? '仅双方都选择时，优先通过 EasyTier 连接 Akkio 洛杉矶公益节点。节点可见双方 IP 与流量，文件端到端加密。共享额度有限，服务可能下线。'
                      : 'EasyTier 无需账号，直连时自动建立临时专网，离房后清除。'}</p>
                    {window.lumenDesktop?.transport?.tailnet && (
                      <div className="set-switch-row">
                        <span>Tailscale · {authorized ? '已授权' : '可选'}
                          <small>{inRoom ? '请在入房前管理授权。' : authorizing === 'login'
                            ? '请在系统浏览器中完成授权。'
                            : '云端房间可用。双方需在同一专网内，文件可能经 Tailscale 中继。授权保存在本机。'}</small>
                        </span>
                        {!inRoom && <button type="button" className="link-btn" disabled={authorizing === 'logout'}
                          onClick={() => void account()}>{authorizing === 'login' ? '取消授权' : authorizing ? '正在移除…' : authorized ? '移除授权' : '去授权'}</button>}
                      </div>
                    )}
                    {accountMessage && <p className="field-hint" role="status">{accountMessage}</p>}
                  </div>
                )}
                <p className="field-hint">仅在普通房间生效。保存后重新入房，TURN 和实时转发仍需手动选择。</p>
              </details>
              {deviceList && (
                <div className="device-list">
                  <h3>可信设备 · 本次运行</h3>
                  <p className="field-hint">QUIC 在本次运行中使用同一设备公钥。双方任一应用重启后需重新核对。移除信任在下次连接时生效。</p>
                  {devices.length === 0 && <span className="field-hint">尚未信任设备</span>}
                  {devices.map(device => (
                    <div key={device.fingerprint} className="set-switch-row">
                      <span>{device.name}<small title={device.fingerprint}>指纹 {device.fingerprint.slice(0, 16)}</small></span>
                      <button type="button" className="link-btn" aria-label={`移除信任 ${device.name}`}
                        onClick={() => void deviceList(device.fingerprint).then(setDevices).catch(() => setError('移除信任失败'))}>
                        移除信任
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {IS_DESKTOP_APP && (
            <section className="set-section">
              <h3>文件保存</h3>
              <label className="set-switch-row">
                <span>保存时使用固定目录<small>仍需点击保存，重名文件会自动编号</small></span>
                <span className="switch">
                  <input
                    type="checkbox"
                    checked={s.autoSave}
                    onChange={(e) => s.setAutoSave(e.target.checked)}
                  />
                </span>
              </label>
              {s.autoSave && (
                <div className="proxy-fields set-proxy-fields" style={{ marginTop: 10 }}>
                  <label className="field">
                    <span className="field-label">保存目录</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        className="input"
                        value={s.downloadDir}
                        placeholder={DESKTOP_CONNECTION?.defaultDownloadDir || '默认系统下载目录'}
                        onChange={(e) => s.setDownloadDir(e.target.value)}
                      />
                      <button type="button" className="btn ghost" onClick={() => void pickDownloadDir()} disabled={busy}>
                        选择
                      </button>
                    </div>
                    <span className="field-hint">留空则使用系统默认下载目录；已有同名文件时自动添加 (1)、(2) 编号，不会覆盖原文件。</span>
                  </label>
                </div>
              )}
            </section>
          )}

          <section className="set-section">
            <h3>开源许可</h3>
            <div className="source-links">
              <span>SendShuttle 传梭</span>
              <ServiceLink label="本版本源码" url={import.meta.env.VITE_SENDSHUTTLE_SOURCE_URL || __SOURCE_URL__} />
            </div>
            <details className="license-text">
              <summary>AGPL-3.0-only 许可证全文</summary>
              <pre tabIndex={0}>{licenseText}</pre>
            </details>
          </section>

          {error && <div className="notice danger">{error}</div>}
          {leaveOnSave && <div className="notice" role="status">更改连接方式会退出房间并中断传输。请先保存收到的文件。</div>}

          <div className="sheet-actions set-actions">
            <button type="button" className="btn ghost" onClick={close} disabled={busy}>取消</button>
            <button type="button" className="btn primary"
              onClick={() => leaveOnSave && beforeLeave ? beforeLeave(save) : void save()} disabled={busy || !!authorizing}>
              {busy ? '保存中…' : leaveOnSave ? '保存并退出房间' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
