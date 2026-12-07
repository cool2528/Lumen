import { useEffect, useMemo, useState } from 'react';
import type { useLumen } from '../lib/useLumen';
import type { SharedPayload } from '../App';
import { IS_DESKTOP_APP, PLATFORM_ICON } from '../lib/env';
import { fetchInfo } from '../lib/relay';
import MessageList from './MessageList';
import Composer from './Composer';
import QrSheet from './QrSheet';
import { IconArrowLeft, IconBolt, IconQr, IconSpinner, IconUsers, IconX } from './icons';

type Lumen = ReturnType<typeof useLumen>;

type Props = {
  lumen: Lumen;
  pendingShare: SharedPayload | null;
  onShareConsumed: () => void;
};

export default function ChatView({ lumen, pendingShare, onShareConsumed }: Props) {
  const [qrOpen, setQrOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [serviceMode, setServiceMode] = useState<'lan' | 'cloud' | 'unknown'>('unknown');

  useEffect(() => {
    void fetchInfo().then((i) => setServiceMode(i?.mode === 'cloud' ? 'cloud' : i?.mode === 'lan' ? 'lan' : 'unknown'));
  }, []);

  /* 桌面端拖拽上传 */
  useEffect(() => {
    let depth = 0;
    const onEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      depth++;
      setDragOver(true);
    };
    const onLeave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragOver(false);
    };
    const onOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      depth = 0;
      setDragOver(false);
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      void lumen.sendFiles(e.dataTransfer.files);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [lumen]);

  const others = useMemo(() => lumen.peers.filter((p) => p.id !== lumen.me?.id), [lumen.peers, lumen.me]);
  const typing = useMemo(
    () => lumen.typingPeers.map((id) => lumen.peers.find((p) => p.id === id)).filter(Boolean) as any[],
    [lumen.typingPeers, lumen.peers],
  );
  const p2pOpen = Object.values(lumen.links).filter((s) => s === 'open').length;
  const online = lumen.status === 'online';
  const mode = lumen.tailnet ? 'tailnet' : serviceMode;
  const modeLabel = mode === 'tailnet' ? 'Tailscale' : mode === 'cloud' ? '云端' : mode === 'lan' ? '局域网' : '服务模式未知';

  return (
    <div className="chat">
      <div className="chat-aurora" aria-hidden />

      <header className="top">
        <button className="round-btn" onClick={lumen.disconnect} aria-label="离开房间" title="离开房间">
          <IconArrowLeft />
        </button>

        <div className="top-center">
          <div className="top-room">
            <span className="room-dot" />
            {lumen.room}
          </div>
          <div className="top-status">
            {online ? (
              <>
                <span className="status-pill">
                  <IconUsers width={13} height={13} />
                  {lumen.peers.length}
                </span>
                {p2pOpen > 0 && (
                  <span className="status-pill accent">
                    <IconBolt width={13} height={13} />
                    P2P ×{p2pOpen}
                  </span>
                )}
                {IS_DESKTOP_APP ? (
                  <button className={`status-pill ${mode}`} onClick={lumen.disconnect} title="离开房间并切换连接方式" aria-label={`当前${modeLabel}，切换连接方式`}>
                    {modeLabel} ▾
                  </button>
                ) : (
                  <span className={`status-pill ${mode}`}>{modeLabel}</span>
                )}
              </>
            ) : (
              <span className="status-pill warn">
                <IconSpinner width={13} height={13} />
                {lumen.reconnectIn > 0 ? `${lumen.reconnectIn}s 后重连` : '连接中…'}
              </span>
            )}
          </div>
        </div>

        <button
          className="round-btn"
          onClick={() => setMembersOpen((v) => !v)}
          aria-label="成员"
          title="成员列表"
        >
          <span className="avatar-stack">
            {others.slice(0, 2).map((p) => (
              <i key={p.id} style={{ background: p.color }}>
                {p.name.slice(0, 1).toUpperCase()}
              </i>
            ))}
            {others.length === 0 && <i className="empty" />}
          </span>
        </button>

        <button className="round-btn" onClick={() => setQrOpen(true)} aria-label="二维码" title="邀请二维码">
          <IconQr />
        </button>
      </header>

      {membersOpen && (
        <div className="members">
          <div className="members-head">
            <span>房间成员 · {lumen.peers.length}</span>
            <button className="link-btn" onClick={() => setMembersOpen(false)}>
              收起
            </button>
          </div>
          {(lumen.me ? [lumen.me, ...others] : others).map((p) => (
            <div className="member" key={p.id}>
              <span className="avatar" style={{ background: p.color }}>
                {p.name.slice(0, 1).toUpperCase()}
              </span>
              <span className="member-name">
                {p.name}
                {p.id === lumen.me?.id && <em>（我）</em>}
              </span>
              <span className="member-os">{PLATFORM_ICON[p.platform || 'web'] || '🌐'}</span>
              {lumen.links[p.id] === 'open' && <span className="member-link">直连</span>}
            </div>
          ))}
        </div>
      )}

      <MessageList
        messages={lumen.messages}
        me={lumen.me}
        peers={lumen.peers}
        transfers={lumen.transfers}
        downloads={lumen.downloads}
        typing={typing}
        onRetry={(id) => void lumen.retryFile(id)}
        onLiveRetry={lumen.liveAvailable ? (id) => void lumen.retryFile(id, 'live') : undefined}
        onDownload={(file, token) => void lumen.saveFile(file, token)}
        room={lumen.room}
        mode={mode}
      />

      {lumen.error && (
        <div className="toast danger" onClick={lumen.clearError}>
          <span>{lumen.error}</span>
          <IconX width={16} height={16} />
        </div>
      )}

      <Composer
        onSend={lumen.sendText}
        onFiles={lumen.sendFiles}
        onTyping={lumen.sendTyping}
        online={online}
        pendingShare={pendingShare}
        onShareConsumed={onShareConsumed}
      />

      <QrSheet open={qrOpen} room={lumen.room} tailnet={lumen.tailnet} onClose={() => setQrOpen(false)} />

      {dragOver && (
        <div className="drop-mask">
          <div className="drop-inner">
            <IconBolt width={40} height={40} />
            <p>松手即发送</p>
            <span>{lumen.tailnet ? '通过 Tailscale 发送' : '图片自动内嵌，大文件优先直连'}</span>
          </div>
        </div>
      )}
    </div>
  );
}
