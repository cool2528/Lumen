import { useEffect, useMemo, useState } from 'react';
import { randomRoomCode } from '@sendshuttle/shared';
import { fetchInfo } from '../lib/relay';
import {
  DESKTOP_CONNECTION, HOME_ORIGIN, INVITE_ORIGIN, IS_DESKTOP_APP, IS_NATIVE_APP,
  copyText, detectPlatform, inviteUrl, roomScope, useLanInvite, useRoomEndpoint,
} from '../lib/env';
import { invitationUrl, isLoopback, parseRoomTarget, suggestedName } from '../lib/invitation';
import { getName, getRooms, setName } from '../lib/session';
import { useConnectionSettings } from '../lib/useConnectionSettings';
import type { SharedPayload } from '../App';
import type { Theme } from '../lib/theme';
import { IconBolt, IconCheck, IconCloud, IconCopy, IconSettings, IconWifi } from './icons';
import ThemeToggle from './ThemeToggle';
import SettingsSheet from './SettingsSheet';
import RecoveredFiles from './RecoveredFiles';
import ServiceLink from './ServiceLink';

type Props = {
  onEnter: (room: string, name: string) => void;
  error: string | null;
  onClearError: () => void;
  shared: SharedPayload | null;
  theme: Theme;
  onToggleTheme: () => void;
  onThemeChange: (theme: Theme) => void;
};

export default function Gate({ onEnter, error, onClearError, shared, theme, onToggleTheme, onThemeChange }: Props) {
  const [suggestion] = useState(() => suggestedName(detectPlatform(), randomRoomCode(3)));
  const [name, setLocalName] = useState(() => getName() || suggestion);
  const [room, setRoom] = useState(() => {
    const codes = new URLSearchParams(location.search).getAll('room');
    if (!codes.length) return '';
    const initial = codes.length === 1 && parseRoomTarget(codes[0]);
    return initial && !initial.origin ? initial.room : location.href;
  });
  const [info, setInfo] = useState<{ mode?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [serverError, setServerError] = useState('');
  const settings = useConnectionSettings();
  const { connectionMode, setConnectionMode, tailnetAvailable } = settings;
  const [showModes, setShowModes] = useState(connectionMode !== 'cloud');
  const target = parseRoomTarget(room);
  const creating = !room.trim();
  const invalid = !creating && !target;
  const origin = target?.origin;
  const visiting = origin && origin !== HOME_ORIGIN && origin !== INVITE_ORIGIN;
  const openInBrowser = visiting && !IS_DESKTOP_APP && !IS_NATIVE_APP;
  const loopback = visiting && isLoopback(new URL(origin).hostname);
  const needsTailnet = !origin && IS_DESKTOP_APP && connectionMode === 'tailnet' && !tailnetAvailable;
  const disabled = busy || needsTailnet || invalid || !!loopback;

  useEffect(() => {
    if (IS_DESKTOP_APP || IS_NATIVE_APP) return;
    void fetchInfo().then(data => {
      useLanInvite(data);
      setInfo(data);
    });
  }, []);

  const scope = roomScope(connectionMode);
  const recent = useMemo(() => getRooms(scope).slice(0, 4), [scope]);
  const mode = IS_DESKTOP_APP ? connectionMode : info?.mode;
  const local = mode === 'lan' || mode === 'tailnet';
  const roomHint = local
    ? '只需一台设备建房。其他设备请扫码或使用完整邀请链接。'
    : '创建后让另一台设备扫码，或输入相同的房间号。';

  const changeRoom = (value: string) => {
    setRoom(value);
    setServerError('');
    setCopied(false);
    onClearError();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (disabled || openInBrowser) return;
    onClearError();
    setBusy(true);
    setServerError('');
    try {
      if (!origin) await settings.apply();
      await useRoomEndpoint(origin);
      const nickname = name.trim().slice(0, 32) || suggestion;
      const page = new URL(location.href);
      if (page.searchParams.has('room')) {
        page.searchParams.delete('room');
        history.replaceState(history.state, '', page);
      }
      setName(nickname);
      onEnter(target?.room || randomRoomCode(), nickname);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : '无法加入房间，请检查网络后重试');
      setBusy(false);
    }
  };

  const copyLink = async () => {
    setBusy(true);
    const code = target?.room || randomRoomCode();
    if (!target) changeRoom(code);
    try {
      if (!origin) await settings.apply();
      const url = origin ? invitationUrl(origin, code) : inviteUrl(code);
      if (!url) throw new Error('没找到可用的局域网地址，请连接 Wi-Fi 后重试');
      await copyText(url);
      setServerError('');
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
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
              SendShuttle<span className="brand-cn">传梭</span>
            </h1>
            <p>电脑、手机之间传文件和聊天</p>
          </div>
          <button type="button" className="round-btn settings-entry" onClick={() => setSettingsOpen(true)}
            disabled={busy} aria-haspopup="dialog" aria-label="设置" title="设置">
            <IconSettings />
          </button>
        </header>

        {IS_DESKTOP_APP && <RecoveredFiles />}
        <form className="card gate-card" onSubmit={submit}>
          <div className="gate-intro">
            <h2>{visiting ? '收到房间邀请' : target ? '加入房间 ' + target.room : '开始互传'}</h2>
            <p>{visiting ? '请确认链接来自你认识的人。' : target && (!local || origin) ? '核对房间号，加入后就能和对方互传。' : roomHint}</p>
          </div>
          <div className="field">
            <div className="field-label">
              <label htmlFor="room-code">房间号或邀请链接</label>
              {!creating && <button type="button" className="link-btn" disabled={busy} onClick={() => changeRoom('')}>清空</button>}
            </div>
            <div className="room-row">
              <input
                id="room-code" className={`input room-input${target && !origin && target.room.length <= 10 ? ' is-code' : ''}`}
                value={room}
                onChange={e => changeRoom(e.target.value)}
                onFocus={e => e.target.select()}
                placeholder="留空创建新房间，或粘贴邀请链接"
                autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                enterKeyHint="go" disabled={busy} aria-invalid={invalid}
              />
              <button type="button" className="icon-btn" onClick={copyLink} disabled={disabled}
                title={copied ? '已复制邀请链接' : '复制邀请链接'} aria-label="复制邀请链接">
                {copied ? <IconCheck /> : <IconCopy />}
              </button>
            </div>
            {copied && <span className="field-hint" role="status">邀请链接已复制，发给另一台设备即可</span>}
            {invalid && <span className="set-inline-error" role="alert">请粘贴完整邀请链接，或输入最多 24 位字母和数字</span>}
            {loopback && <span className="set-inline-error" role="alert">这是本机地址，请让对方重新复制邀请链接</span>}
            {visiting && !loopback && <div className="notice visit-target" role="status">
              <strong>房间 {target.room} · {origin}</strong>
              <span>{openInBrowser ? '将打开此网站，请在新页面确认加入。' : '只在本次加入时连接，退出后恢复原来的服务。'}</span>
            </div>}
          </div>
          {!openInBrowser && <label className="field gate-name">
            <span className="field-label">对方看到的名字 <span>可修改</span></span>
            <input className="input" value={name} onChange={e => setLocalName(e.target.value)}
              onFocus={e => e.target.select()} disabled={busy}
              placeholder="例如：小明的 MacBook" maxLength={32} autoComplete="nickname" enterKeyHint="go" />
          </label>}

          {shared && (
            <div className="notice">
              <strong>检测到系统分享</strong>
              <span>{shared.files.length ? `${shared.files.length} 个文件待发送` : shared.text || shared.url || '文本内容'}</span>
              <em>进入房间后可预览，确认发送前不会发给对方</em>
            </div>
          )}
          {(serverError || error) && <div className="notice danger" role="alert">{serverError || error}</div>}
          {openInBrowser && !loopback
            ? <a className="btn primary" href={invitationUrl(origin, target.room)} target="_blank" rel="noreferrer noopener">打开邀请网站</a>
            : <button className="btn primary" type="submit" disabled={disabled}>
            <IconBolt width={18} height={18} />
            {busy ? '请稍候…' : needsTailnet ? '等待 Tailscale 连接'
              : creating ? '创建新房间' : '加入房间'}
          </button>}

          {IS_DESKTOP_APP && !origin && <div className="gate-network">
            <button type="button" className="link-btn network-toggle" aria-expanded={showModes}
              onClick={() => setShowModes(value => !value)} disabled={busy}>
              {connectionMode === 'cloud' ? '更多连接方式' : connectionMode === 'lan' ? '在这台电脑上建房' : 'Tailscale 建房'}
              <span aria-hidden>{showModes ? '−' : '+'}</span>
            </button>
            {showModes && (
              <fieldset className="connection-field" disabled={busy}>
                <legend className="field-label">连接方式</legend>
                <div className="connection-options">
                  <label className={`connection-option ${connectionMode === 'cloud' ? 'selected' : ''}`}>
                    <input type="radio" name="connection" value="cloud" checked={connectionMode === 'cloud'} onChange={() => { setConnectionMode('cloud'); setServerError(''); }} />
                    <IconCloud />
                    <span><b>默认</b><small>跨网也能用</small></span>
                  </label>
                  <label className={`connection-option ${connectionMode === 'lan' ? 'selected' : ''}`}>
                    <input type="radio" name="connection" value="lan" checked={connectionMode === 'lan'} onChange={() => { setConnectionMode('lan'); setServerError(''); }} />
                    <IconWifi />
                    <span><b>局域网</b><small>同一 Wi-Fi</small></span>
                  </label>
                  <label className={`connection-option ${connectionMode === 'tailnet' ? 'selected' : ''}`}>
                    <input type="radio" name="connection" value="tailnet" checked={connectionMode === 'tailnet'} onChange={() => { setConnectionMode('tailnet'); setServerError(''); }} />
                    <IconBolt />
                    <span><b>Tailscale 建房</b><small>{settings.checkingTailnet ? '检测中…' : tailnetAvailable ? '系统专网 · 已就绪' : settings.tailnetError ? '检测失败' : '需要系统客户端'}</small></span>
                  </label>
                </div>
                {connectionMode === 'tailnet' ? (
                  <div className="tailnet-guide" aria-live="polite">
                    {needsTailnet
                      ? <span>{settings.tailnetError ? '检测失败。' : '尚未检测到本机 Tailscale 地址。'}
                        {DESKTOP_CONNECTION?.meshAvailable && '只想传文件时，选择云端房间即可，无需额外安装。'}
                        用专网建房需要两台设备安装并登录 Tailscale，加入同一个 Tailnet 后重新检测。</span>
                      : <span>已检测到本机 Tailscale 地址。在这台电脑建房，另一台设备连接同一个 Tailnet 后，用浏览器打开邀请链接。</span>}
                    <div>
                      {needsTailnet && <ServiceLink url="https://tailscale.com/download" label="官方下载" />}
                      <button type="button" className="link-btn" disabled={settings.checkingTailnet}
                        onClick={() => { setServerError(''); void settings.refreshTailnet(); }}>重新检测</button>
                    </div>
                  </div>
                ) : <span className="field-hint">{connectionMode === 'cloud' ? '两端输入同一房间号，即可自动尝试直连'
                  : '在这台电脑建房，同一 Wi-Fi 下的其他设备请扫码或粘贴完整邀请链接'}</span>}
              </fieldset>
            )}
          </div>}
          {DESKTOP_CONNECTION?.nativeTransport && !settings.nativeRtc && typeof RTCPeerConnection === 'undefined' &&
            <div className="notice">
              <span>当前模式无法与网页直传文件。</span>
              <button type="button" className="link-btn" disabled={busy} onClick={async () => {
                setBusy(true);
                setServerError('');
                try { await settings.restoreAutomatic(); }
                catch (err) { setServerError(err instanceof Error ? err.message : '无法恢复自动选择'); }
                finally { setBusy(false); }
              }}>恢复自动选择</button>
            </div>}
        </form>

        {!origin && recent.length > 0 && (
          <section className="recent">
            <h2>最近房间</h2>
            <div className="recent-list">
              {recent.map((r) => (
                <button
                  key={r.room}
                  className="chip"
                  onClick={() => {
                    changeRoom(r.room);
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

      </main>

      <footer className="gate-foot">
        {mode && <span className={`badge ${mode}`}>
          <i />
          {mode === 'cloud' ? '云端服务' : mode === 'tailnet' ? 'Tailscale 服务' : '本地 / 局域网服务'}
        </span>}
        {!IS_DESKTOP_APP && (
          <span className="foot-theme">
            <ThemeToggle theme={theme} onToggle={onToggleTheme} className="theme-mini" />
            <span>{theme === 'dark' ? '深色' : '浅色'}</span>
          </span>
        )}
      </footer>

      {settingsOpen && (
        <SettingsSheet
          settings={settings}
          theme={theme}
          onThemeChange={onThemeChange}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
