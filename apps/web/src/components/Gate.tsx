import { useEffect, useMemo, useRef, useState } from 'react';
import { normalizeRoom, randomRoomCode } from '@lumen/shared';
import { fetchInfo } from '../lib/relay';
import { IS_DESKTOP_APP, copyText, inviteUrl } from '../lib/env';
import { getName, getRooms, setName } from '../lib/session';
import { useConnectionSettings } from '../lib/useConnectionSettings';
import type { SharedPayload } from '../App';
import type { Theme } from '../lib/theme';
import { IconBolt, IconCheck, IconCloud, IconCopy, IconSettings, IconWifi } from './icons';
import ThemeToggle from './ThemeToggle';
import SettingsSheet from './SettingsSheet';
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
  const [name, setLocalName] = useState(() => getName());
  const [room, setRoom] = useState(() => normalizeRoom(new URLSearchParams(location.search).get('room') || '') || getRooms()[0]?.room || randomRoomCode());
  const [info, setInfo] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [serverError, setServerError] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const settings = useConnectionSettings();
  const { connectionMode, setConnectionMode, tailnetAvailable } = settings;
  const needsTailnet = IS_DESKTOP_APP && connectionMode === 'tailnet' && !tailnetAvailable;

  useEffect(() => {
    void fetchInfo().then((data) => setInfo(data));
  }, []);

  useEffect(() => {
    if (!getName() && nameRef.current) nameRef.current.focus();
  }, []);

  const recent = useMemo(() => getRooms().slice(0, 4), []);
  const mode = IS_DESKTOP_APP ? connectionMode : info?.mode;

  const settingsSummary = IS_DESKTOP_APP
    ? `${connectionMode === 'cloud' ? '云端' : connectionMode === 'lan' ? '局域网' : 'Tailscale'} · ${settings.proxyMode === 'custom' ? '自定义代理' : settings.proxyMode === 'direct' ? '直连网络' : '跟随系统代理'}`
    : '服务器、主题与提示音';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || needsTailnet) return;
    onClearError();
    setBusy(true);
    try {
      await settings.apply();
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
      await settings.apply();
      const url = inviteUrl(normalizeRoom(room));
      if (!url) throw new Error('未找到可用的局域网地址，请检查网络连接');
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
                <label className={`connection-option ${connectionMode === 'tailnet' ? 'selected' : ''}`}>
                  <input type="radio" name="connection" value="tailnet" checked={connectionMode === 'tailnet'} onChange={() => { setConnectionMode('tailnet'); setServerError(''); }} />
                  <IconBolt />
                  <span><b>Tailscale</b><small>{settings.checkingTailnet ? '检测中…' : tailnetAvailable ? '跨网 · 已就绪' : settings.tailnetError ? '检测失败' : '跨网 · 未就绪'}</small></span>
                </label>
              </div>
              {connectionMode === 'tailnet' ? (
                <div className="tailnet-guide" aria-live="polite">
                  {needsTailnet
                    ? <span>{settings.tailnetError ? '检测失败。' : '尚未检测到本机 Tailscale 地址。'}请在两台设备上安装并登录 Tailscale，加入同一个 Tailnet 后重新检测。</span>
                    : <span>已检测到本机 Tailscale 地址。在这台电脑建房，另一台设备连接同一个 Tailnet 后，用浏览器打开邀请链接。</span>}
                  <div>
                    {needsTailnet && <ServiceLink url="https://tailscale.com/download" label="官方下载" />}
                    <button type="button" className="link-btn" disabled={settings.checkingTailnet}
                      onClick={() => { setServerError(''); void settings.refreshTailnet(); }}>重新检测</button>
                  </div>
                </div>
              ) : <span className="field-hint">{connectionMode === 'cloud' ? '两端输入同一房间号即可，Lumen 会自动尝试直连'
                : '在这台电脑创建房间，其他设备需连接同一网络'}</span>}
            </fieldset>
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
              <button type="button" className="icon-btn" onClick={copyLink} title={copied ? '已复制邀请链接' : '复制邀请链接'} disabled={busy || needsTailnet}>
                {copied ? <IconCheck /> : <IconCopy />}
              </button>
            </div>
            <span className="field-hint">{connectionMode === 'tailnet' ? '只需一台电脑建房，其他设备通过邀请链接加入' : '同一房间号的设备可以互传文件、聊天'}</span>
          </label>

          <button
            type="button"
            className="settings-entry"
            onClick={() => setSettingsOpen(true)}
            disabled={busy}
            aria-haspopup="dialog"
          >
            <span className="settings-entry-icon"><IconSettings width={17} height={17} /></span>
            <span className="settings-entry-text">
              <b>连接与外观设置</b>
              <small>{settingsSummary}</small>
            </span>
            <span className="settings-entry-arrow" aria-hidden>›</span>
          </button>

          <button className="btn primary" type="submit" disabled={busy || needsTailnet}>
            <IconBolt width={18} height={18} />
            {needsTailnet ? '等待 Tailscale 连接' : '进入房间'}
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
              <span>直连失败手动选择</span>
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
