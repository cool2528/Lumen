import { useState } from 'react';
import { formatBytes } from '@sendshuttle/shared';
import { turnServer, type TurnConfig } from '../lib/turn';
import { IconX } from './icons';
import ServiceLink from './ServiceLink';

type Props = {
  file: { name: string; size: number };
  initial?: TurnConfig;
  onClose: () => void;
  onSend: (server: RTCIceServer, remember?: TurnConfig) => void;
};

export default function TurnSheet({ file, initial, onClose, onSend }: Props) {
  const [config, setConfig] = useState<TurnConfig>(initial || { address: 'free.expressturn.com:3478', username: '', password: '' });
  const [remember, setRemember] = useState(Boolean(initial));
  const [error, setError] = useState('');
  return (
    <div className="sheet-mask" onClick={onClose}>
      <form className="sheet settings-sheet" role="dialog" aria-label="使用 TURN 中继" aria-modal="true"
        autoComplete="off" onClick={e => e.stopPropagation()} onSubmit={e => {
          e.preventDefault();
          try {
            onSend(turnServer(config), remember ? config : undefined);
          } catch (err) {
            setError(err instanceof Error ? err.message : '请检查 TURN 配置');
          }
        }}>
        <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭"><IconX /></button>
        <h2>使用 TURN 中继</h2>
        <p className="sheet-sub turn-file">{file.name} · {formatBytes(file.size)}</p>
        <div className="set-body">
          <div className="turn-guide">
            <strong>没有可用的 TURN 服务器？</strong>
            <p>已填好 ExpressTURN 免费地址。注册后从 Dashboard 复制 Username 和 Password，无需 Secret Key。免费档每月 1,000 GB，以官网为准。</p>
            <ServiceLink url="https://www.expressturn.com/" label="ExpressTURN 官网" />
            <p>临时测试可用 rstream 免登录生成的凭据，有效期一小时。将 TURN 地址、用户名和密码填入下方。</p>
            <ServiceLink url="https://rstream.io/tools/turn-server" label="rstream 临时测试工具" />
          </div>
          <label className="field">
            <span className="field-label">TURN 地址</span>
            <input className="input" value={config.address} placeholder="turn:example.com:3478" required
              autoCapitalize="none" spellCheck={false} onChange={e => setConfig({ ...config, address: e.target.value })} />
            <span className="field-hint">支持自建服务。原生通道使用 TURN/UDP，TCP 和 TLS 地址需要系统 WebRTC 支持。</span>
          </label>
          <label className="field">
            <span className="field-label">TURN 用户名</span>
            <input className="input" value={config.username} required autoFocus={!initial} autoCapitalize="none" spellCheck={false}
              onChange={e => setConfig({ ...config, username: e.target.value })} />
          </label>
          <label className="field">
            <span className="field-label">TURN 密码</span>
            <input className="input" type="password" value={config.password} required autoComplete="new-password"
              onChange={e => setConfig({ ...config, password: e.target.value })} />
          </label>
          <label className="field-label turn-remember">
            <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
            本次入房期间记住配置，离开房间即清除
          </label>
          <span className="field-hint">仅发送方需要配置，双方需使用支持 TURN 的新版。该文件的加密数据将经所选服务器发往在线成员，消耗该账号的流量。SendShuttle 不保存密码到磁盘。</span>
          {error && <p role="alert" className="set-inline-error">{error}</p>}
          <button type="submit" className="btn primary">用 TURN 发送此文件</button>
        </div>
      </form>
    </div>
  );
}
