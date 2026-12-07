import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { inviteUrl } from '../lib/env';
import { IconCheck, IconCopy, IconX } from './icons';

type Props = {
  open: boolean;
  room: string;
  tailnet: boolean;
  onClose: () => void;
};

export default function QrSheet({ open, room, tailnet, onClose }: Props) {
  const [dataUrl, setDataUrl] = useState('');
  const [copied, setCopied] = useState<'link' | 'code' | null>(null);

  const url = inviteUrl(room);

  useEffect(() => {
    if (!open || !url) {
      setDataUrl('');
      return;
    }
    void QRCode.toDataURL(url, {
      width: 520,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0a1020', light: '#ffffff' },
    })
      .then(setDataUrl)
      .catch(() => setDataUrl(''));
  }, [open, url]);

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
      await navigator.clipboard.writeText(kind === 'link' ? url! : room);
      setCopied(kind);
      setTimeout(() => setCopied(null), 1600);
    } catch {
      /* 无剪贴板权限 */
    }
  };

  const share = async () => {
    try {
      if (!url) return;
      if (navigator.share) {
        await navigator.share({ title: 'Lumen 流明 · 加入房间', text: `房间号 ${room}`, url });
      } else {
        await copy('link');
      }
    } catch {
      /* 用户取消 */
    }
  };

  return (
    <div className="sheet-mask" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grab" />
        <button className="sheet-close" onClick={onClose} aria-label="关闭">
          <IconX />
        </button>

        <h2>扫码加入</h2>
        <p className="sheet-sub">{tailnet ? '另一台设备连接同一个 Tailnet 后，扫码加入房间' : '用另一台设备的相机扫描，即可进入同一个房间'}</p>

        <div className="qr-box">
          {dataUrl ? <img src={dataUrl} alt={`房间 ${room} 二维码`} /> : <div className="qr-loading">{url ? '生成中…' : '未找到局域网地址'}</div>}
        </div>

        <button className="code-pill" onClick={() => copy('code')}>
          <span>{room}</span>
          {copied === 'code' ? <IconCheck width={16} height={16} /> : <IconCopy width={16} height={16} />}
        </button>

        <div className="sheet-actions">
          <button className="btn ghost" onClick={() => copy('link')} disabled={!url}>
            {copied === 'link' ? '已复制链接' : '复制邀请链接'}
          </button>
          <button className="btn primary" onClick={share} disabled={!url}>
            分享
          </button>
        </div>

        {!tailnet && <p className="sheet-tip">
          {location.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
            ? '提示：同一 WiFi 下扫码最快；外网访问请使用隧道或已部署的域名。'
            : '提示：当前为 HTTP 局域网地址，部分浏览器会限制摄像头/剪贴板，属正常现象。'}
        </p>}
      </div>
    </div>
  );
}
