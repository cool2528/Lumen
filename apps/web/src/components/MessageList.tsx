import { useEffect, useMemo, useRef, useState } from 'react';
import { formatBytes, formatTime, type ChatRecord, type Peer } from '@lumen/shared';
import type { TransferState } from '../lib/useLumen';
import { IconCheck, IconDownload, IconFile, IconImage, IconRefresh, IconSpinner } from './icons';

type Props = {
  messages: ChatRecord[];
  me: Peer | null;
  peers: Peer[];
  transfers: Record<string, TransferState>;
  typing: Peer[];
  onRetry: (fileId: string) => void;
  room: string;
  mode: 'lan' | 'cloud';
};

export default function MessageList({
  messages,
  me,
  peers,
  transfers,
  typing,
  onRetry,
  room,
  mode,
}: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [lightbox, setLightbox] = useState<string | null>(null);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const peerMap = useMemo(() => {
    const m = new Map<string, Peer>();
    for (const p of peers) m.set(p.id, p);
    if (me) m.set(me.id, me);
    return m;
  }, [peers, me]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  };

  return (
    <>
      <div className="msgs" ref={scroller} onScroll={onScroll}>
        <div className="msgs-inner">
          <div className="room-intro">
            <div className="room-intro-badge">{mode === 'cloud' ? '☁️ 边缘节点' : '📶 局域网'}</div>
            <h3>房间 {room}</h3>
            <p>
              发送文件时优先走点对点直连；P2P 无法建立时自动切换{mode === 'cloud' ? ' Cloudflare R2 ' : '服务端'}中转。
            </p>
          </div>

          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const showMeta = !prev || prev.from !== m.from || m.ts - prev.ts > 3 * 60 * 1000;
            return (
              <Row
                key={m.id}
                record={m}
                mine={!!me && m.from === me.id}
                peer={peerMap.get(m.from)}
                showMeta={showMeta}
                transfer={m.file ? transfers[m.file.id] : undefined}
                onOpenImage={setLightbox}
                onRetry={onRetry}
              />
            );
          })}

          {typing.length > 0 && (
            <div className="typing-row">
              <span className="typing-dots">
                <i />
                <i />
                <i />
              </span>
              {typing.map((p) => p.name).join('、')} 正在输入…
            </div>
          )}
        </div>
      </div>

      {lightbox && (
        <div className="lightbox" onClick={() => setLightbox(null)}>
          <img src={lightbox} alt="" />
          <button className="lightbox-close" onClick={() => setLightbox(null)} aria-label="关闭">
            ✕
          </button>
        </div>
      )}
    </>
  );
}

/* ───────────────────── 单条消息 ───────────────────── */

function Row({
  record,
  mine,
  peer,
  showMeta,
  transfer,
  onOpenImage,
  onRetry,
}: {
  record: ChatRecord;
  mine: boolean;
  peer?: Peer;
  showMeta: boolean;
  transfer?: TransferState;
  onOpenImage: (url: string) => void;
  onRetry: (id: string) => void;
}) {
  if (record.kind === 'system') {
    return <div className="sys-row">{record.text}</div>;
  }

  const color = peer?.color || record.color || '#38bdf8';
  const name = peer?.name || record.name || '对方';

  const imageUrl =
    record.file?.dataUrl ||
    (record.file?.mode === 'relay' && record.file.url ? `${record.file.url}?inline=1` : undefined) ||
    transfer?.blobUrl;

  return (
    <div className={`msg ${mine ? 'mine' : 'theirs'}`}>
      {!mine && (
        <div className="msg-avatar" style={{ background: color }} aria-hidden>
          {name.slice(0, 1).toUpperCase()}
        </div>
      )}
      <div className="msg-body">
        {showMeta && !mine && <div className="msg-name">{name}</div>}

        {record.kind === 'image' && imageUrl ? (
          <button className="bubble image" onClick={() => onOpenImage(imageUrl)}>
            <img src={imageUrl} alt={record.file?.name || '图片'} loading="lazy" />
            {showMeta && <span className="img-time">{formatTime(record.ts)}</span>}
          </button>
        ) : record.kind === 'file' && record.file ? (
          <FileCard
            file={record.file}
            transfer={transfer}
            mine={mine}
            ts={record.ts}
            onRetry={onRetry}
          />
        ) : (
          <div className="bubble text">
            <span className="bubble-text">{record.text}</span>
            <span className="bubble-time">{formatTime(record.ts)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/* ───────────────────── 文件卡片 ───────────────────── */

function FileCard({
  file,
  transfer,
  mine,
  ts,
  onRetry,
}: {
  file: NonNullable<ChatRecord['file']>;
  transfer?: TransferState;
  mine: boolean;
  ts: number;
  onRetry: (id: string) => void;
}) {
  const isImg = /^image\//i.test(file.mime || '');
  const status = transfer?.status || (file.mode === 'relay' ? 'done' : 'pending');
  const progress = transfer?.progress ?? (file.mode === 'relay' ? 1 : 0);

  const href =
    transfer?.blobUrl ||
    (file.mode === 'relay' && file.url ? file.url : undefined);

  const canDownload = !!href && (status === 'done' || file.mode === 'relay');
  const downloading = status === 'active' && !mine;

  return (
    <div className={`filecard ${mine ? 'mine' : ''} ${status}`}>
      <div className="filecard-icon">
        {isImg ? <IconImage width={22} height={22} /> : <IconFile width={22} height={22} />}
      </div>

      <div className="filecard-main">
        <div className="filecard-name" title={file.name}>
          {file.name}
        </div>
        <div className="filecard-meta">
          <span>{formatBytes(file.size)}</span>
          <span className="dot-sep">·</span>
          <span className="mode-tag">
            {file.mode === 'p2p' ? 'P2P 直连' : file.mode === 'relay' ? '中转' : '内嵌'}
          </span>
          {mine && <span className="dot-sep">·</span>}
          {mine && <span>{formatTime(ts)}</span>}
        </div>

        {(downloading || (mine && status === 'active')) && (
          <div className="progress">
            <div className="progress-bar" style={{ transform: `scaleX(${Math.max(0.02, progress)})` }} />
            <span className="progress-num">{Math.round(progress * 100)}%</span>
          </div>
        )}

        {status === 'failed' && (
          <div className="filecard-err">
            传输失败{transfer?.error ? `：${transfer.error}` : ''}
            {mine && (
              <button className="link-btn" onClick={() => onRetry(file.id)}>
                改用中转
              </button>
            )}
          </div>
        )}

        {!mine && status === 'pending' && (
          <div className="filecard-wait">
            <IconSpinner width={14} height={14} /> 等待点对点通道…
          </div>
        )}
      </div>

      {canDownload ? (
        <a className="filecard-btn" href={href} download={file.name} title="下载">
          <IconDownload width={18} height={18} />
        </a>
      ) : status === 'done' ? (
        <div className="filecard-btn done" title="已完成">
          <IconCheck width={18} height={18} />
        </div>
      ) : mine && status === 'failed' ? (
        <button className="filecard-btn" onClick={() => onRetry(file.id)} title="重试">
          <IconRefresh width={18} height={18} />
        </button>
      ) : null}
    </div>
  );
}
