import { useEffect, useMemo, useRef, useState } from 'react';
import { normalizeRoom, randomRoomCode } from '@lumen/shared';
import { fetchInfo } from '../lib/relay';
import { IS_NATIVE_APP, ORIGIN, setServerOrigin } from '../lib/env';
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
  const [room, setRoom] = useState(() => getRooms()[0]?.room || randomRoomCode());
  const [info, setInfo] = useState<any>(null);
  const [sound, setSound] = useState(() => getSoundOn());
  const [busy, setBusy] = useState(false);
  const [serverUrl, setServerUrl] = useState(ORIGIN);
  const [serverError, setServerError] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void fetchInfo().then((data) => setInfo(data));
  }, []);

  useEffect(() => {
    if (!getName() && nameRef.current) nameRef.current.focus();
  }, []);

  const recent = useMemo(() => getRooms().slice(0, 4), []);
  const mode = info?.mode === 'cloud' ? 'cloud' : 'lan';

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onClearError();
    if (IS_NATIVE_APP) {
      try {
        setServerOrigin(serverUrl);
        setServerError('');
      } catch {
        setServerError('请输入完整的服务器地址，例如 https://example.com');
        return;
      }
    }
    const code = normalizeRoom(room) || randomRoomCode();
    const nickname = (name || '我').trim().slice(0, 32);
    setName(nickname);
    setBusy(true);
    onEnter(code, nickname);
  };

  const copyLink = () => {
    if (IS_NATIVE_APP) {
      try {
        setServerOrigin(serverUrl);
        setServerError('');
      } catch {
        setServerError('请先填写有效的服务器地址');
        return;
      }
    }
    const url = `${ORIGIN}/?room=${normalizeRoom(room)}`;
    navigator.clipboard?.writeText(url).catch(() => {});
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
          {IS_NATIVE_APP && (
            <label className="field">
              <span className="field-label">服务器地址</span>
              <input
                className="input"
                type="url"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://example.com"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
              />
              <span className="field-hint">输入可访问的 Lumen 服务地址，之后可随时修改</span>
            </label>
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
              <button type="button" className="icon-btn" onClick={copyLink} title="复制邀请链接">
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
        <span className={`badge ${mode}`}>
          <i />
          {mode === 'cloud' ? 'Cloudflare 边缘节点' : '本地 / 局域网服务'}
        </span>
        {info?.urls?.length > 0 && (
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
