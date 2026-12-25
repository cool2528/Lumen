import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { copyText, inviteUrl } from '../lib/env';
import { isLoopback } from '../lib/invitation';
import { IconCheck, IconCopy, IconX } from './icons';

type Props = {
  open: boolean;
  room: string;
  mode: LumenDesktopMode | 'unknown';
  onClose: () => void;
};

export function inviteHint(mode: Props['mode'], room: string) {
  const url = inviteUrl(room);
  if (!url) return '没有找到可用的网络地址，请连接 Wi-Fi 后重新建房。';
  if (isLoopback(new URL(url).hostname)) return '当前链接只在本机有效。要邀请其他设备，请用局域网或可访问的服务建房。';
  if (mode === 'tailnet') return '另一台设备连上同一个 Tailscale 网络后，扫码或打开邀请链接。';
  if (mode === 'lan') return '请连接同一个 Wi-Fi，再扫码或打开邀请链接。';
  return '让另一台设备扫码、打开邀请链接，或在同一服务输入房间号。';
}

export function InviteCode({ room }: { room: string }) {
  const [image, setImage] = useState('');
  const [failed, setFailed] = useState(false);
  const url = inviteUrl(room);

  useEffect(() => {
    if (!url || isLoopback(new URL(url).hostname)) return;
    let active = true;
    setFailed(false);
    setImage('');
    void QRCode.toDataURL(url, {
      width: 520, margin: 3, errorCorrectionLevel: 'M',
      color: { dark: '#0a1020', light: '#ffffff' },
    }).then(data => { if (active) setImage(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [url]);

  if (!url || isLoopback(new URL(url).hostname)) return null;
  if (failed) return <p className="field-hint">二维码生成失败，请复制邀请链接</p>;
  return <div className="qr-box">
    {image ? <img src={image} alt={`房间 ${room} 二维码`} /> : <span className="qr-loading">生成中…</span>}
  </div>;
}

export default function QrSheet({ open, room, mode, onClose }: Props) {
  const [copied, setCopied] = useState<'link' | 'code' | null>(null);
  const [copyError, setCopyError] = useState(false);
  const url = inviteUrl(room);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const copy = async (kind: 'link' | 'code') => {
    try {
      if (kind === 'link' && !url) return;
      await copyText(kind === 'link' ? url! : room);
      setCopyError(false);
      setCopied(kind);
      setTimeout(() => setCopied(null), 1600);
    } catch {
      setCopyError(true);
    }
  };

  const share = async () => {
    try {
      if (!url) return;
      if (navigator.share) {
        await navigator.share({ title: 'SendShuttle 传梭 · 加入房间', text: `房间号 ${room}`, url });
      } else {
        await copy('link');
      }
    } catch {
      /* 取消分享时不自动改写剪贴板 */
    }
  };

  return (
    <div className="sheet-mask" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="邀请加入房间" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grab" />
        <button className="sheet-close" onClick={onClose} aria-label="关闭">
          <IconX />
        </button>

        <h2>邀请加入房间</h2>
        <p className="sheet-sub">{inviteHint(mode, room)}</p>
        <InviteCode room={room} />

        <button className="code-pill" title="复制房间号" onClick={() => copy('code')}>
          <span>{room}</span>
          {copied === 'code' ? <IconCheck width={16} height={16} /> : <IconCopy width={16} height={16} />}
        </button>

        <div className="sheet-actions">
          <button className="btn ghost" onClick={() => copy('link')} disabled={!url}>
            {copied === 'link' ? '已复制链接' : '复制邀请链接'}
          </button>
          {typeof navigator.share === 'function' && <button className="btn primary" onClick={share} disabled={!url}>
            分享
          </button>}
        </div>

        {copyError && <p role="alert">复制失败，请选中链接手动复制</p>}
        {url && <input readOnly className="input invite-address" aria-label="邀请链接" value={url}
          onFocus={e => e.target.select()} onClick={e => e.currentTarget.select()} />}
      </div>
    </div>
  );
}
