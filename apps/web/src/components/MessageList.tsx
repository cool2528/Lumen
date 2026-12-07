import { useEffect, useMemo, useRef, useState } from 'react';
import { formatBytes, formatTime, type ChatRecord, type Peer } from '@lumen/shared';
import type { DownloadState, TransferState } from '../lib/useLumen';
import { fileUrl, IS_DESKTOP_APP } from '../lib/env';
import { IconCheck, IconDownload, IconFile, IconImage, IconRefresh, IconSpinner } from './icons';

type Props = {
  messages: ChatRecord[];
  me: Peer | null;
  peers: Peer[];
  transfers: Record<string, TransferState>;
  downloads: Record<string, DownloadState>;
  typing: Peer[];
  onRetry: (fileId: string) => void;
  onLiveRetry?: (fileId: string) => void;
  onDownload: (file: NonNullable<ChatRecord['file']>, diskToken?: string) => void;
  room: string;
  mode: LumenDesktopMode | 'unknown';
};

export default function MessageList({
  messages,
  me,
  peers,
  transfers,
  downloads,
  typing,
  onRetry,
  onLiveRetry,
  onDownload,
  room,
  mode,
}: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const liveLabel = mode === 'tailnet' ? 'Tailscale 传输' : '实时转发';

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, transfers]);

  const pendingTransfers = useMemo(() => {
    const visible = new Set(messages.map((m) => m.file?.id).filter(Boolean));
    return Object.values(transfers).filter((t) => t.dir === 'out' && !visible.has(t.id)).sort((a, b) => a.ts - b.ts);
  }, [messages, transfers]);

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
            <div className="room-intro-badge">{mode === 'tailnet' ? 'Tailscale' : mode === 'cloud' ? '☁️ 云端' : mode === 'lan' ? '📶 局域网' : '连接房间'}</div>
            <h3>房间 {room}</h3>
            <p>
              {mode === 'tailnet' ? '文件通过当前 Tailnet 连接传输。' : '文件优先点对点直传；超过 25 MiB 的文件不会自动上传云端。'}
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
                download={m.file ? downloads[m.file.id] : undefined}
                liveLabel={liveLabel}
                onOpenImage={setLightbox}
                onRetry={onRetry}
                onLiveRetry={onLiveRetry}
                onDownload={onDownload}
              />
            );
          })}

          {pendingTransfers.map((t) => (
            <Row key={`pending-${t.id}`} record={{
              id: `pending-${t.id}`, room, from: me?.id || '', name: me?.name || '我',
              color: me?.color || '#38bdf8', kind: 'file', text: '', ts: t.ts,
              file: { id: t.id, name: t.name, size: t.size, mime: t.mime, mode: t.mode },
            }} mine peer={me || undefined} showMeta={false} transfer={t} download={downloads[t.id]} liveLabel={liveLabel}
              onOpenImage={setLightbox} onRetry={onRetry} onLiveRetry={onLiveRetry} onDownload={onDownload} />
          ))}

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
  download,
  liveLabel,
  onOpenImage,
  onRetry,
  onLiveRetry,
  onDownload,
}: {
  record: ChatRecord;
  mine: boolean;
  peer?: Peer;
  showMeta: boolean;
  transfer?: TransferState;
  download?: DownloadState;
  liveLabel: string;
  onOpenImage: (url: string) => void;
  onRetry: (id: string) => void;
  onLiveRetry?: (id: string) => void;
  onDownload: (file: NonNullable<ChatRecord['file']>, diskToken?: string) => void;
}) {
  if (record.kind === 'system') {
    return <div className="sys-row">{record.text}</div>;
  }

  const color = peer?.color || record.color || '#38bdf8';
  const name = peer?.name || record.name || '对方';

  const imageUrl =
    record.file?.dataUrl ||
    (record.file?.mode === 'relay' && record.file.url ? fileUrl(record.file.url, true) : undefined) ||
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
            download={download}
            liveLabel={liveLabel}
            mine={mine}
            ts={record.ts}
            onRetry={onRetry}
            onLiveRetry={onLiveRetry}
            onDownload={onDownload}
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
  download,
  liveLabel,
  mine,
  ts,
  onRetry,
  onLiveRetry,
  onDownload,
}: {
  file: NonNullable<ChatRecord['file']>;
  transfer?: TransferState;
  download?: DownloadState;
  liveLabel: string;
  mine: boolean;
  ts: number;
  onRetry: (id: string) => void;
  onLiveRetry?: (id: string) => void;
  onDownload: (file: NonNullable<ChatRecord['file']>, diskToken?: string) => void;
}) {
  const isImg = /^image\//i.test(file.mime || '');
  const status = transfer?.status || (file.mode === 'relay' ? 'done' : 'pending');
  const downloadActive = download?.status === 'starting' || download?.status === 'active';
  const progress = download?.status === 'active' ? download.progress : transfer?.progress ?? 0;
  const canDownload = status === 'done' && (!!transfer?.blobUrl || !!transfer?.diskToken || (file.mode === 'relay' && !!file.url));
  const showProgress = download?.status === 'active' || status === 'active';
  const progressLabel = download?.status === 'active' ? '下载中' : mine ? '发送中' : '接收中';
  const mode = transfer?.mode || file.mode;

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
            {mode === 'p2p' ? 'P2P 直连' : mode === 'live' ? liveLabel : mode === 'relay' ? '中转' : '内嵌'}
          </span>
          {mine && <span className="dot-sep">·</span>}
          {mine && <span>{formatTime(ts)}</span>}
        </div>

        {showProgress && (
          <div className="progress" role="progressbar" aria-label={progressLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
            <div className="progress-bar" style={{ transform: `scaleX(${Math.max(0.02, progress)})` }} />
            <span className="progress-num">{progressLabel} {Math.round(progress * 100)}%</span>
          </div>
        )}

        {download?.status === 'starting' && <div className="filecard-wait">请选择保存位置…</div>}
        {download?.status === 'done' && <div className="filecard-saved">{IS_DESKTOP_APP ? '已保存' : '已开始保存'}</div>}
        {download?.status === 'failed' && <div className="filecard-err">下载失败：{download.error}</div>}
        {status === 'done' && !mine && (transfer?.diskToken || transfer?.blobUrl) && !download && (
          <div className="filecard-wait">已接收，请点击保存</div>
        )}

        {status === 'failed' && (
          <div className="filecard-err">
            传输失败{transfer?.error ? `：${transfer.error}` : ''}
            {mine && transfer?.retryable !== false && (
              <button className="link-btn" onClick={() => onRetry(file.id)}>
                重试
              </button>
            )}
          </div>
        )}

        {status === 'failed' && mine && transfer?.retryable !== false && onLiveRetry && (
          <div className="filecard-live">
            <button className="link-btn" onClick={() => onLiveRetry(file.id)}>
              {mode === 'live' ? '重试实时转发' : '改用实时转发'}
            </button>
            <span>双方需在线，文件不会保存在云端</span>
          </div>
        )}

        {status === 'pending' && (
          <div className="filecard-wait">
            <IconSpinner width={14} height={14} />
            {mode === 'live' ? '准备实时转发…' : mine ? '正在建立点对点连接…' : '等待点对点传输…'}
          </div>
        )}
      </div>

      {downloadActive ? (
        <div className="filecard-btn" title="正在下载"><IconSpinner width={18} height={18} /></div>
      ) : canDownload && transfer?.blobUrl ? (
        <a className="filecard-btn" href={transfer.blobUrl} download={file.name} title="保存文件" aria-label={`保存 ${file.name}`}>
          <IconDownload width={18} height={18} />
        </a>
      ) : canDownload ? (
        <button className="filecard-btn" onClick={() => onDownload(file, transfer?.diskToken)} title="保存文件" aria-label={`保存 ${file.name}`}>
          <IconDownload width={18} height={18} />
        </button>
      ) : status === 'done' ? (
        <div className="filecard-btn done" title="已完成">
          <IconCheck width={18} height={18} />
        </div>
      ) : mine && status === 'failed' && transfer?.retryable !== false ? (
        <button className="filecard-btn" onClick={() => onRetry(file.id)} title="重试">
          <IconRefresh width={18} height={18} />
        </button>
      ) : null}
    </div>
  );
}
