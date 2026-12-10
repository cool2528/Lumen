import { useEffect, useMemo, useRef, useState } from 'react';
import { normalizeRoom, randomRoomCode } from '@lumen/shared';
import { fetchInfo } from '../lib/relay';
import { DESKTOP_CONNECTION, IS_DESKTOP_APP, IS_NATIVE_APP, ORIGIN, inviteUrl, setDesktopConnection, setServerOrigin } from '../lib/env';
import { getName, getRooms, getSoundOn, setName, setSoundOn } from '../lib/session';
import type { SharedPayload } from '../App';
import { IconBolt, IconCloud, IconCopy, IconWifi } from './icons';

type Props = {
  onEnter: (room: string, name: string) => void;
  error: string | null;
  onClearError: () => void;
  shared: SharedPayload | null;
};

export default function Gate({ onEnter, error, onClearError, shared }: Props) {
  const [name, setLocalName] = useState(() => getName());
  const [room, setRoom] = useState(() => normalizeRoom(new URLSearchParams(location.search).get('room') || '') || getRooms()[0]?.room || randomRoomCode());
  const [info, setInfo] = useState<any>(null);
  const [sound, setSound] = useState(() => getSoundOn());
  const [busy, setBusy] = useState(false);
  const [connectionMode, setConnectionMode] = useState<LumenDesktopMode>(DESKTOP_CONNECTION?.mode || 'cloud');
  const [tailnetAvailable, setTailnetAvailable] = useState(DESKTOP_CONNECTION?.tailnetAvailable ?? false);
  const [serverUrl, setServerUrl] = useState(DESKTOP_CONNECTION?.cloudUrl || ORIGIN);
  const [proxyMode, setProxyMode] = useState<'system' | 'direct' | 'custom'>(DESKTOP_CONNECTION?.proxyMode || 'system');
  const [proxyUrl, setProxyUrl] = useState(DESKTOP_CONNECTION?.proxyUrl || '');
  const [proxyExpanded, setProxyExpanded] = useState(DESKTOP_CONNECTION?.proxyMode === 'custom');
  const [forwardedPorts, setForwardedPorts] = useState(DESKTOP_CONNECTION?.forwardedPorts || '');
  const [autoMapPorts, setAutoMapPorts] = useState(DESKTOP_CONNECTION?.autoMapPorts ?? true);
  const [serverError, setServerError] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void fetchInfo().then((data) => setInfo(data));
  }, []);

  useEffect(() => {
    if (!getName() && nameRef.current) nameRef.current.focus();
  }, []);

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

  const recent = useMemo(() => getRooms().slice(0, 4), []);
  const mode = IS_DESKTOP_APP ? connectionMode : info?.mode;

  const applyConnection = async () => {
    if (IS_DESKTOP_APP) await setDesktopConnection(connectionMode, serverUrl, proxyMode, proxyUrl, forwardedPorts, autoMapPorts);
    else if (IS_NATIVE_APP) setServerOrigin(serverUrl);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    onClearError();
    setBusy(true);
    try {
      await applyConnection();
      setServerError('');
    } catch (err) {
      setServerError(err instanceof Error ? err.message : '无法切换连接方式');
      setBusy(false);
      return;
    }
    const code = normalizeRoom(room) || randomRoomCode();
    const nickname = (name || '我').trim().slice(0, 32);
    const page = new URL(location.href);
    if (page.searchParams.has('room')) {
      page.searchParams.delete('room');
      history.replaceState(history.state, '', page);
    }
    setName(nickname);
    onEnter(code, nickname);
  };

  const copyLink = async () => {
    setBusy(true);
    try {
      await applyConnection();
      const url = inviteUrl(normalizeRoom(room));
      if (!url) throw new Error('未找到可用的局域网地址，请检查网络连接');
      await navigator.clipboard.writeText(url);
      setServerError('');
    } catch (err) {
      setServerError(err instanceof Error ? err.message : '无法复制邀请链接');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gate">
      <div className="aurora" aria-hidden />
      <div className="gate-grid" aria-hidden />

      <main className="gate-main">
        <header className="brand">
          <img className="brand-mark" src="/icon.svg" alt="" width={56} height={56} />
          <div className="brand-text">
            <h1>
              LUMEN<span className="brand-cn">流明</span>
            </h1>
            <p>局域网满速 · 点对点直传 · 跨端即时聊天</p>
          </div>
        </header>

        <form className="card gate-card" onSubmit={submit}>
          {IS_DESKTOP_APP && (
            <fieldset className="connection-field" disabled={busy}>
              <legend className="field-label">连接方式</legend>
              <div className="connection-options">
                <label className={`connection-option ${connectionMode === 'cloud' ? 'selected' : ''}`}>
                  <input type="radio" name="connection" value="cloud" checked={connectionMode === 'cloud'} onChange={() => { setConnectionMode('cloud'); setServerError(''); }} />
                  <IconCloud />
                  <span><b>云端</b><small>免安装跨网</small></span>
                </label>
                <label className={`connection-option ${connectionMode === 'lan' ? 'selected' : ''}`}>
                  <input type="radio" name="connection" value="lan" checked={connectionMode === 'lan'} onChange={() => { setConnectionMode('lan'); setServerError(''); }} />
                  <IconWifi />
                  <span><b>局域网</b><small>同一 Wi-Fi</small></span>
                </label>
                {(tailnetAvailable || connectionMode === 'tailnet') && <label className={`connection-option ${connectionMode === 'tailnet' ? 'selected' : ''}`}>
                  <input type="radio" name="connection" value="tailnet" checked={connectionMode === 'tailnet'} onChange={() => { setConnectionMode('tailnet'); setServerError(''); }} />
                  <IconBolt />
                  <span><b>Tailscale</b><small>跨网私有连接</small></span>
                </label>}
              </div>
              <span className="field-hint">{connectionMode === 'cloud' ? '两端输入同一房间号即可，Lumen 会自动尝试直连'
                : connectionMode === 'tailnet' ? '在这台电脑托管房间，其他设备连接同一个 Tailnet 后打开邀请链接'
                : '在这台电脑创建房间，其他设备需连接同一网络'}</span>
            </fieldset>
          )}
          {(IS_NATIVE_APP || (IS_DESKTOP_APP && connectionMode === 'cloud')) && (
            <label className="field">
              <span className="field-label">服务器地址</span>
              <input
                className="input"
                type="url"
                value={serverUrl}
                onChange={(e) => { setServerUrl(e.target.value); setServerError(''); }}
                placeholder="https://example.com"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={busy}
                required
              />
              <span className="field-hint">输入可访问的 Lumen 服务地址，之后可随时修改</span>
            </label>
          )}
          {IS_DESKTOP_APP && connectionMode === 'cloud' && (
            <details className="proxy-settings" open={proxyExpanded} onToggle={(e) => setProxyExpanded(e.currentTarget.open)}>
              <summary>
                <span>代理设置</span>
                <span>{proxyMode === 'custom' ? '自定义代理' : proxyMode === 'direct' ? '不使用代理' : '跟随系统'}</span>
              </summary>
              <div className="proxy-fields">
                <label className="field">
                  <span className="field-label">代理方式</span>
                  <select className="input" value={proxyMode} disabled={busy} onChange={(e) => { setProxyMode(e.target.value as typeof proxyMode); setServerError(''); }}>
                    <option value="system">跟随系统设置</option>
                    <option value="custom">自定义代理</option>
                    <option value="direct">不使用代理</option>
                  </select>
                </label>
                {proxyMode === 'custom' && (
                  <label className="field">
                    <span className="field-label">代理地址</span>
                    <input className="input" type="text" value={proxyUrl} disabled={busy}
                      onChange={(e) => { setProxyUrl(e.target.value); setServerError(''); }}
                      placeholder="http://127.0.0.1:7890" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
                    <span className="field-hint">支持 HTTP、HTTPS 和 SOCKS5，不支持账号密码</span>
                  </label>
                )}
                <span className="field-hint">代理用于云端聊天和文件转发。P2P 直连使用设备的网络。</span>
              </div>
            </details>
          )}
          {connectionMode === 'cloud' && DESKTOP_CONNECTION?.webrtcUdpRange && (
            <details className="port-settings">
              <summary><span>P2P 直连端口</span><span>{forwardedPorts || (autoMapPorts ? '自动映射' : '自动选端口')}</span></summary>
              <div className="proxy-fields">
                <label className="field">
                  <span className="field-label">已转发的 UDP 端口</span>
                  <input className="input" value={forwardedPorts} disabled={busy}
                    placeholder="例如 48200-48215" onChange={e => { setForwardedPorts(e.target.value); setServerError(''); }} />
                </label>
                <label className="switch">
                  <input type="checkbox" checked={autoMapPorts} disabled={busy || Boolean(forwardedPorts.trim())}
                    onChange={(e) => setAutoMapPorts(e.target.checked)} />
                  <span>自动请求路由器映射</span>
                </label>
                <span className="field-hint">直连尚未建立时，Lumen 会尝试通过 PCP 或 NAT-PMP 临时映射 UDP 端口。已有手动转发的端口也可以填入上方。</span>
              </div>
            </details>
          )}
          <label className="field">
            <span className="field-label">你的昵称</span>
            <input
              ref={nameRef}
              className="input"
              value={name}
              onChange={(e) => setLocalName(e.target.value)}
              placeholder="例如：小明的 MacBook"
              maxLength={32}
              autoComplete="nickname"
              enterKeyHint="next"
            />
          </label>

          <label className="field">
            <span className="field-label">
              房间号
              <button
                type="button"
                className="link-btn"
                onClick={() => setRoom(randomRoomCode())}
              >
                换一个
              </button>
            </span>
            <div className="room-row">
              <input
                className="input room-input"
                value={room}
                onChange={(e) => setRoom(normalizeRoom(e.target.value))}
                placeholder="6 位房间号"
                maxLength={24}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
              />
              <button type="button" className="icon-btn" onClick={copyLink} title="复制邀请链接" disabled={busy}>
                <IconCopy />
              </button>
            </div>
            <span className="field-hint">同一房间号的设备可以互传文件、聊天</span>
          </label>

          <button className="btn primary" type="submit" disabled={busy}>
            <IconBolt width={18} height={18} />
            进入房间
          </button>

          {shared && (
            <div className="notice">
              <strong>检测到系统分享</strong>
              <span>
                {shared.files.length > 0
                  ? `${shared.files.length} 个文件待发送`
                  : shared.text || shared.url || '文本内容'}
              </span>
              <em>进入房间后会自动发送</em>
            </div>
          )}

          {(serverError || error) && <div className="notice danger">{serverError || error}</div>}
        </form>

        {recent.length > 0 && (
          <section className="recent">
            <h2>最近房间</h2>
            <div className="recent-list">
              {recent.map((r) => (
                <button
                  key={r.room}
                  className="chip"
                  onClick={() => {
                    setRoom(r.room);
                    if (r.name) setLocalName(r.name);
                  }}
                >
                  <span className="chip-code">{r.room}</span>
                  <span className="chip-name">{r.name || '—'}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="gate-feats">
          <div className="feat">
            <IconWifi />
            <div>
              <b>同网直连</b>
              <span>千兆局域网跑满带宽</span>
            </div>
          </div>
          <div className="feat">
            <IconCloud />
            <div>
              <b>跨网中转</b>
              <span>P2P 不通自动兜底</span>
            </div>
          </div>
          <div className="feat">
            <IconBolt />
            <div>
              <b>零安装</b>
              <span>扫码即用，可加到桌面</span>
            </div>
          </div>
        </section>
      </main>

      <footer className="gate-foot">
        {mode && <span className={`badge ${mode}`}>
          <i />
          {mode === 'cloud' ? '云端服务' : mode === 'tailnet' ? 'Tailscale 服务' : '本地 / 局域网服务'}
        </span>}
        {!IS_DESKTOP_APP && info?.urls?.length > 0 && (
          <span className="foot-url">手机访问 {info.urls[0]}</span>
        )}
        <label className="switch">
          <input
            type="checkbox"
            checked={sound}
            onChange={(e) => {
              setSound(e.target.checked);
              setSoundOn(e.target.checked);
            }}
          />
          <span>提示音</span>
        </label>
      </footer>
    </div>
  );
}
