import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatBytes, formatTime, type ChatRecord, type Peer } from '@sendshuttle/shared';
import { MAX_STORAGE_RELAY, type DownloadState, type TransferState } from '../lib/useSendShuttle';
import { phaseInfo, type Route } from '../lib/delivery';
import { copyText, fileUrl, IS_DESKTOP_APP } from '../lib/env';
import { InviteCode, inviteHint } from './QrSheet';
import { IconArchive, IconArrowDown, IconCheck, IconCode, IconCopy, IconDownload, IconFile, IconFileText, IconImage, IconMusic, IconPlay, IconSpinner, IconVideo, IconX } from './icons';

type LightboxState = { url: string; video: boolean };

function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const fmt = (x: Date) => `${x.getMonth() + 1}月${x.getDate()}日`;
  if (d.toDateString() === today.toDateString()) return '今天';
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  return d.getFullYear() === today.getFullYear() ? `${fmt(d)} · ${week}` : `${d.getFullYear()}年${fmt(d)} · ${week}`;
}

/** 搜索命中高亮：大小写不敏感地把 query 子串包成 <mark>，当前命中项加 current 强调 */
function renderHighlighted(text: string, query: string, current: boolean): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: ReactNode[] = [];
  let pos = 0;
  let k = 0;
  for (;;) {
    const i = lower.indexOf(needle, pos);
    if (i < 0) break;
    if (i > pos) out.push(text.slice(pos, i));
    out.push(
      <mark key={k++} className={current ? 'search-hl current' : 'search-hl'}>
        {text.slice(i, i + q.length)}
      </mark>,
    );
    pos = i + q.length;
  }
  out.push(text.slice(pos));
  return out;
}

function formatEta(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

/** 按类型给文件卡片着色并换图标（mime 优先，扩展名兜底），让传输状态比颜色先被读到。 */
type FileKind = 'image' | 'video' | 'audio' | 'archive' | 'code' | 'doc' | 'other';
function fileKindOf(name: string, mime: string): FileKind {
  const m = (mime || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'audio';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return 'archive';
  if (['js', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'c', 'cpp', 'h', 'java', 'json', 'html', 'css', 'sh', 'md'].includes(ext)) return 'code';
  if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv'].includes(ext)) return 'doc';
  return 'other';
}
const FILE_KIND_ICON: Record<FileKind, typeof IconFile> = {
  image: IconImage, video: IconVideo, audio: IconMusic,
  archive: IconArchive, code: IconCode, doc: IconFileText, other: IconFile,
};

type FallbackActions = {
  live?: (id: string) => void;
  managed?: (id: string) => void;
  turn?: (id: string) => void;
  store?: (id: string) => void;
};

type Props = {
  online: boolean;
  locked: boolean;
  linkCopied: boolean;
  onUnlock: () => void;
  messages: ChatRecord[];
  me: Peer | null;
  peers: Peer[];
  transfers: Record<string, TransferState>;
  downloads: Record<string, DownloadState>;
  typing: Peer[];
  onRetry: (fileId: string) => void;
  fallback: FallbackActions;
  onDownload: (file: NonNullable<ChatRecord['file']>, diskToken?: string) => void;
  onCancelTransfer?: (id: string) => void;
  onPause: (id: string, paused: boolean) => void;
  onCopyInvite?: () => void;
  onOpenQr?: () => void;
  onOpenSaved?: (path: string, kind: 'file' | 'folder') => void;
  onBlobSaved?: (fileId: string) => void;
  /** 搜索关键词与当前命中的消息 id（由 ChatView 搜索条驱动） */
  highlightQuery?: string;
  highlightId?: string;
  room: string;
  mode: LumenDesktopMode | 'unknown';
};

export default function MessageList({
  online,
  locked,
  linkCopied,
  onUnlock,
  messages,
  me,
  peers,
  transfers,
  downloads,
  typing,
  onRetry,
  fallback,
  onDownload,
  onCancelTransfer,
  onPause,
  onCopyInvite,
  onOpenQr,
  onOpenSaved,
  onBlobSaved,
  highlightQuery = '',
  highlightId,
  room,
  mode,
}: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [unreadAway, setUnreadAway] = useState(0);
  const prevCount = useRef(messages.length);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const liveLabel = mode === 'tailnet' ? 'Tailscale 传输' : '实时转发';
  const alone = peers.length <= 1;

  const peerMap = useMemo(() => {
    const m = new Map<string, Peer>();
    for (const p of peers) m.set(p.id, p);
    if (me) m.set(me.id, me);
    return m;
  }, [peers, me]);

  // 实时文件卡片不进公共历史。数据先到或重连时错过回显，也能从本地传输记录保存文件。
  const rows = useMemo(() => {
    const visible = new Set(messages.map(m => m.file?.id).filter(Boolean));
    const pending = Object.values(transfers)
      .filter(t => !visible.has(t.id) && !t.cancelled && (t.dir === 'out' || t.peer))
      .sort((a, b) => a.ts - b.ts)
      .map((t): ChatRecord => {
        const from = t.dir === 'out' ? me?.id || '' : t.peer!;
        const sender = peerMap.get(from);
        return {
          id: `pending-${t.id}`, room, from, name: sender?.name || (t.dir === 'out' ? '我' : '对方'),
          color: sender?.color || '#38bdf8', kind: 'file', text: '', ts: t.ts,
          file: { id: t.id, name: t.name, size: t.size, mime: t.mime, mode: t.mode },
        };
      });
    return pending.length ? messages.concat(pending) : messages;
  }, [messages, transfers, me, room, peerMap]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
  }, [rows.length]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el?.firstElementChild || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);

  const showDayAt = useMemo(() => {
    let lastRealDay = '';
    return rows.map((m) => {
      if (m.kind === 'system') return false;
      const day = new Date(m.ts).toDateString();
      const show = day !== lastRealDay;
      lastRealDay = day;
      return show;
    });
  }, [rows]);

  // 搜索跳转：定位到当前命中消息
  useEffect(() => {
    if (!highlightId) return;
    document.getElementById(`msg-${highlightId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlightId]);

  // 上翻阅读时统计错过的新消息，供回到底部按钮提示
  useEffect(() => {
    const delta = messages.length - prevCount.current;
    prevCount.current = messages.length;
    if (delta > 0 && !stick.current) setUnreadAway((n) => n + delta);
  }, [messages.length]);

  const scrollToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    setAtBottom(true);
    setUnreadAway(0);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    stick.current = bottom;
    setAtBottom(bottom);
    if (bottom) setUnreadAway(0);
  };

  return (
    <>
    <div className="msgs-wrap">
      <div className="msgs" ref={scroller} onScroll={onScroll}>
        <div className="msgs-inner">
          {!online ? (
            <div className="room-intro" role="status">
              <h3>正在连接房间 {room}</h3>
              <p>连接成功后就能收发文件。</p>
            </div>
          ) : alone && locked ? (
            <div className="room-intro">
              <h3>房间已锁定</h3>
              <button className="btn ghost" type="button" onClick={onUnlock}>解锁，让对方加入</button>
            </div>
          ) : alone ? (
            <div className="room-intro room-intro-empty">
              <h3>等待另一台设备加入</h3>
              <div className="invite-number">{room}</div>
              {!rows.some(row => row.kind !== 'system') && <InviteCode room={room} />}
              <p>{inviteHint(mode, room)}</p>
              {(onCopyInvite || onOpenQr) && (
                <div className="room-intro-actions">
                  {onCopyInvite && <button type="button" className="btn primary" onClick={onCopyInvite}>{linkCopied ? '已复制链接' : '复制邀请链接'}</button>}
                  {onOpenQr && <button type="button" className="btn ghost" onClick={onOpenQr}>更多邀请方式</button>}
                </div>
              )}
            </div>
          ) : (
            <div className="room-intro">
              <div className="room-intro-badge">{mode === 'tailnet' ? 'Tailscale 房间' : mode === 'cloud' ? '云端房间' : mode === 'lan' ? '局域网房间' : '连接房间'}</div>
              <p>
                {mode === 'tailnet' ? '文件通过当前 Tailscale 网络传输。' : '点击下方回形针选择文件，确认收件人后发送。'}
              </p>
            </div>
          )}

          {rows.map((m, i) => {
            const prev = rows[i - 1];
            const pending = i >= messages.length;
            const mine = m.from === me?.id;
            const showMeta = !prev || prev.from !== m.from || m.ts - prev.ts > 3 * 60 * 1000;
            const showDay = showDayAt[i];
            return (
              <div className="msg-group" key={m.file ? `file-${m.from}-${m.file.id}` : m.id}>
                {showDay && <div className="day-row">{dayLabel(m.ts)}</div>}
                <Row
                  record={m}
                  mine={mine}
                  peer={peerMap.get(m.from)}
                  showMeta={showMeta}
                  transfer={m.file ? transfers[m.file.id] : undefined}
                  download={m.file ? downloads[m.file.id] : undefined}
                  liveLabel={liveLabel}
                  onOpenImage={(url) => setLightbox({ url, video: false })}
                  onOpenVideo={(url) => setLightbox({ url, video: true })}
                  onRetry={onRetry}
                  fallback={pending ? fallback : { ...fallback, store: undefined }}
                  onDownload={onDownload}
                  onCancel={onCancelTransfer}
                  onPause={onPause}
                  onOpenSaved={onOpenSaved}
                  onBlobSaved={onBlobSaved}
                  highlightQuery={highlightQuery}
                  highlightCurrent={m.id === highlightId}
                />
              </div>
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

      {!atBottom && messages.length > 0 && (
        <button type="button" className="msgs-fab" onClick={scrollToBottom} aria-label="回到底部">
          <IconArrowDown width={16} height={16} />
          <span>{unreadAway > 0 ? `${unreadAway} 条新消息` : '回到底部'}</span>
        </button>
      )}
    </div>

      {lightbox && (
        <div className="lightbox" onClick={() => setLightbox(null)}>
          {lightbox.video ? (
            <video src={lightbox.url} controls autoPlay playsInline onClick={(e) => e.stopPropagation()} />
          ) : (
            <img src={lightbox.url} alt="" />
          )}
          <button className="lightbox-close" onClick={() => setLightbox(null)} aria-label="关闭">
            <IconX width={18} height={18} />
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
  onOpenVideo,
  onRetry,
  fallback,
  onDownload,
  onCancel,
  onPause,
  onOpenSaved,
  onBlobSaved,
  highlightQuery,
  highlightCurrent,
}: {
  record: ChatRecord;
  mine: boolean;
  peer?: Peer;
  showMeta: boolean;
  transfer?: TransferState;
  download?: DownloadState;
  liveLabel: string;
  onOpenImage: (url: string) => void;
  onOpenVideo: (url: string) => void;
  onRetry: (id: string) => void;
  fallback: FallbackActions;
  onDownload: (file: NonNullable<ChatRecord['file']>, diskToken?: string) => void;
  onCancel?: (id: string) => void;
  onPause: Props['onPause'];
  onOpenSaved?: (path: string, kind: 'file' | 'folder') => void;
  onBlobSaved?: (fileId: string) => void;
  highlightQuery?: string;
  highlightCurrent?: boolean;
}) {
  const [copiedText, setCopiedText] = useState(false);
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
    <div className={`msg ${mine ? 'mine' : 'theirs'}`} id={`msg-${record.id}`}>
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
            fallback={fallback}
            onDownload={onDownload}
            onOpenImage={onOpenImage}
            onOpenVideo={onOpenVideo}
            onCancel={onCancel}
            onPause={onPause}
            onOpenSaved={onOpenSaved}
            onBlobSaved={onBlobSaved}
            highlightQuery={highlightQuery}
            highlightCurrent={highlightCurrent}
          />
        ) : (
          <div className="bubble text">
            <span className="bubble-text">{renderHighlighted(record.text, highlightQuery || '', Boolean(highlightCurrent))}</span>
            <span className="bubble-time" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="link-btn"
                style={{ padding: 0, opacity: copiedText ? 1 : 0.7 }}
                title={copiedText ? '已复制' : '复制文本'}
                aria-label="复制消息文本"
                onClick={() => {
                  void copyText(record.text).then(() => {
                    setCopiedText(true);
                    window.setTimeout(() => setCopiedText(false), 1500);
                  }).catch(() => {});
                }}
              >
                {copiedText ? <IconCheck width={12} height={12} /> : <IconCopy width={12} height={12} />}
              </button>
              {formatTime(record.ts)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/* ───────────────────── 文件卡片 ───────────────────── */

const routeLabels: Record<Route, string> = {
  quic: 'QUIC', easytier: 'EasyTier', akkio: 'Akkio 加密中转', room: '房间加密转发', tailscale: 'Tailscale', rtc: '原生 WebRTC', webview: 'WebRTC', turn: 'TURN',
  'native-turn': 'TURN / UDP', live: '实时转发',
};

function DeliveryDetails({ transfer }: { transfer: TransferState }) {
  const members = transfer.recipients ?? [];
  if (members.length < 2) return null;
  const delivered = members.filter(m => m.delivered).length;
  const failed = members.filter(m => m.error).length;
  return (
    <details className="filecard-members" open={transfer.status !== 'done' && members.length <= 4}>
      <summary>已送达 {delivered} / {members.length}{failed > 0 && ` · ${failed} 人未完成`}</summary>
      <ul>
        {members.map(m => (
          <li key={m.id}>
            <span className="receipt-name" title={m.name}>{m.name}</span>
            <span title={m.route && routeLabels[m.route]}>{!m.route ? '待连接'
              : m.route === 'akkio' || m.route === 'room' ? '加密中转' : m.route === 'live' ? '实时转发' : m.route === 'turn' || m.route === 'native-turn' ? '中继' : '直传'}</span>
            <span>{m.delivered ? '已送达' : m.error ? '未完成' : m.phase ? phaseInfo(m.phase).text : `${Math.floor(m.progress * 100)}%`}</span>
            {m.error && <span className="receipt-error">{m.error}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function FileCard({
  file,
  transfer,
  download,
  liveLabel,
  mine,
  ts,
  onRetry,
  fallback,
  onDownload,
  onOpenImage,
  onOpenVideo,
  onCancel,
  onPause,
  onOpenSaved,
  onBlobSaved,
  highlightQuery,
  highlightCurrent,
}: {
  file: NonNullable<ChatRecord['file']>;
  transfer?: TransferState;
  download?: DownloadState;
  liveLabel: string;
  mine: boolean;
  ts: number;
  onRetry: (id: string) => void;
  fallback: FallbackActions;
  onDownload: (file: NonNullable<ChatRecord['file']>, diskToken?: string) => void;
  onOpenImage: (url: string) => void;
  onOpenVideo: (url: string) => void;
  onCancel?: (id: string) => void;
  onPause: Props['onPause'];
  onOpenSaved?: (path: string, kind: 'file' | 'folder') => void;
  onBlobSaved?: (fileId: string) => void;
  highlightQuery?: string;
  highlightCurrent?: boolean;
}) {
  const kind = fileKindOf(file.name, file.mime || '');
  const KindIcon = FILE_KIND_ICON[kind];
  const status = transfer?.status || (file.mode === 'relay' ? 'done' : 'pending');
  const downloadActive = download?.status === 'starting' || download?.status === 'active';
  const phase = transfer?.phase && !downloadActive ? phaseInfo(transfer.phase) : undefined;
  const progress = download?.status === 'active' ? download.progress : phase?.fraction ?? transfer?.progress ?? 0;
  const waiting = !!phase && phase.fraction == null;
  const canDownload = status === 'done' && (!!transfer?.blobUrl || (!!transfer?.diskToken && download?.status !== 'done') || (file.mode === 'relay' && !!file.url));
  const saveAs = !!transfer?.diskToken && download?.status === 'failed';
  const showProgress = download?.status === 'active' || status === 'active';
  const progressLabel = download?.status === 'active' ? (download.savingLocal ? '保存中' : '下载中') : transfer?.paused
    ? mine ? '已暂停' : '对方已暂停' : phase?.label ?? (mine ? '发送中' : '接收中');
  const percent = Math.floor(progress * 100);
  const mode = transfer?.mode || file.mode;
  const route = transfer?.route ?? (transfer?.recipients?.length === 1 ? transfer.recipients[0].route : undefined);
  const usesRoom = route === 'room' || transfer?.recipients?.some(r => r.route === 'room');
  const usesAkkio = route === 'akkio' || transfer?.recipients?.some(r => r.route === 'akkio');
  const usesTailnet = route === 'tailscale' || transfer?.recipients?.some(r => r.route === 'tailscale');
  const canStore = !!fallback.store && file.size <= MAX_STORAGE_RELAY;
  const showOther = !!fallback.turn || canStore;
  const playableUrl = transfer?.blobUrl || (file.mode === 'relay' && file.url ? fileUrl(file.url) : undefined);
  const preview = file.thumb || (kind === 'image' ? transfer?.blobUrl : undefined);
  const openPreview = playableUrl && kind === 'video'
    ? () => onOpenVideo(playableUrl)
    : playableUrl && kind === 'image' && status === 'done'
      ? () => onOpenImage(playableUrl)
      : undefined;
  const cancellable = Boolean(onCancel) && !downloadActive && (status === 'pending' || status === 'active');
  const speedBps = transfer?.speedBps;
  const copies = transfer?.recipients?.length || 1;
  const etaSeconds = speedBps && speedBps > 0 && progress < 1 ? (file.size * copies * (1 - progress)) / speedBps : undefined;

  return (
    <div className={`filecard ${mine ? 'mine' : ''} ${status}`} id={`filecard-${file.id}`}>
      {preview && (kind === 'image' || kind === 'video') ? (
        openPreview ? (
          <button type="button" className="filecard-thumb" onClick={openPreview} aria-label={`预览 ${file.name}`}>
            <img src={preview} alt="" loading="lazy" />
            {kind === 'video' && <span className="filecard-play"><IconPlay width={14} height={14} /></span>}
          </button>
        ) : (
          <div className="filecard-thumb" aria-hidden>
            <img src={preview} alt="" loading="lazy" />
            {kind === 'video' && <span className="filecard-play"><IconPlay width={14} height={14} /></span>}
          </div>
        )
      ) : openPreview ? (
        <button type="button" className={`filecard-icon kind-${kind}`} onClick={openPreview} aria-label={`预览 ${file.name}`}>
          <KindIcon width={22} height={22} />
        </button>
      ) : (
        <div className={`filecard-icon kind-${kind}`}>
          <KindIcon width={22} height={22} />
        </div>
      )}

      <div className="filecard-main">
        <div className="filecard-name" title={file.name}>
          {renderHighlighted(file.name, highlightQuery || '', Boolean(highlightCurrent))}
        </div>
        <div className="filecard-meta">
          <span>{formatBytes(file.size)}</span>
          <span className="dot-sep">·</span>
          <span
            className="mode-tag"
            title={
              usesRoom ? '通过房间服务实时转发，文件内容端到端加密，不暂存'
              : usesAkkio ? '通过 Akkio 公共节点中转，文件内容端到端加密'
              : usesTailnet ? '已授权的专网可能经 Tailscale 中继，文件在两端加密传输'
                : mode === 'p2p'
                ? `${route ? routeLabels[route] + ' · ' : ''}文件内容直接传到对方设备`
                : mode === 'turn' ? '经发送方选择的 TURN 服务器中继'
                : mode === 'relay'
                  ? '经服务端临时中转，24 小时后自动销毁'
                  : mode === 'live'
                    ? '双方在线实时转发，不落盘云端'
                    : '小文件直接内嵌在消息中'
            }
          >
            {usesRoom ? route === 'room' ? '房间加密转发' : '含加密转发'
              : usesAkkio ? route === 'akkio' ? 'Akkio 加密中转' : '含加密中转'
              : usesTailnet ? route === 'tailscale' ? '专网传输' : '含专网传输'
              : mode === 'p2p' ? '文件直传' : mode === 'turn' ? transfer?.managedTurn ? 'rstream 中继' : 'TURN 中继'
              : mode === 'live' ? liveLabel : mode === 'relay' ? '暂存 24 小时' : '聊天图片'}
          </span>
          {mine && <span className="dot-sep">·</span>}
          {mine && <span>{formatTime(ts)}</span>}
          {mine && mode === 'p2p' && status === 'active' && transfer?.phase?.stage !== 'confirming' && (
            <button type="button" className="link-btn filecard-pause"
              onClick={() => onPause(file.id, !transfer?.paused)}
              aria-label={`${transfer?.paused ? '继续' : '暂停'}传输 ${file.name}`}>
              {transfer?.paused ? '继续' : '暂停'}
            </button>
          )}
          {cancellable && (
            <button type="button" className="link-btn filecard-cancel" onClick={() => onCancel?.(file.id)} aria-label={`取消传输 ${file.name}`}>
              取消
            </button>
          )}
        </div>

        {showProgress && waiting && (
          <div className="filecard-wait" role="status">
            {!transfer?.paused && <IconSpinner width={14} height={14} />}{progressLabel}
          </div>
        )}
        {showProgress && !waiting && (
          <div className="progress" role="progressbar" aria-label={progressLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className="progress-bar" style={{ transform: `scaleX(${Math.max(0.02, progress)})` }} />
            <span className="progress-num">{progressLabel} {percent}%</span>
          </div>
        )}

        {showProgress && speedBps != null && speedBps > 0 && (
          <div className="filecard-speed">
            {copies > 1 && '合计 '}{formatBytes(speedBps)}/s
            {etaSeconds != null && etaSeconds > 0 && <span> · 剩余约 {formatEta(etaSeconds)}</span>}
          </div>
        )}

        {transfer && <DeliveryDetails transfer={transfer} />}
        {!!transfer?.skipped?.length && (
          <div className="filecard-skip">
            因接收上限未发送给{transfer.skipped.map(p => `${p.name}（${formatBytes(p.limit)}）`).join('、')}
          </div>
        )}

        {download?.status === 'starting' && <div className="filecard-wait">请选择保存位置…</div>}
        {download?.status === 'done' && (
          <div className="filecard-saved">
            {IS_DESKTOP_APP || download.savingLocal ? '已保存' : '已开始保存'}
            {download?.path && onOpenSaved && (
              <>
                <button type="button" className="link-btn" onClick={() => onOpenSaved(download.path!, 'file')}>打开文件</button>
                <button type="button" className="link-btn" onClick={() => onOpenSaved(download.path!, 'folder')}>打开文件夹</button>
              </>
            )}
          </div>
        )}
        {download?.status === 'failed' && <div className="filecard-err">{download.error}
          {saveAs && <button className="link-btn" type="button" onClick={() => onDownload(file, transfer?.diskToken)}>另存为…</button>}
        </div>}
        {status === 'done' && !mine && (transfer?.diskToken || transfer?.blobUrl) && !download && (
          <div className="filecard-wait">已收到，待保存</div>
        )}

        {status === 'failed' && (
          <div className="filecard-err">
            {transfer?.error || '传输未完成'}
            {mine && transfer?.retryable !== false && (
              <button className="link-btn" onClick={() => onRetry(file.id)}>
                {usesRoom || usesAkkio ? '重试中转' : liveLabel === 'Tailscale 传输' ? '重试' : '重试直连'}
              </button>
            )}
          </div>
        )}

        {status === 'failed' && mine && transfer?.retryable !== false && !transfer?.directOnly && (fallback.managed || fallback.live || showOther) && (
          <div className="filecard-live">
            {fallback.managed && <>
              <button className="link-btn" onClick={() => fallback.managed?.(file.id)}>使用免费中继</button>
              <span>由 rstream 转发，使用共享额度。双方需在线，文件不暂存。</span>
            </>}
            {fallback.live && <>
              <button className="link-btn" onClick={() => fallback.live?.(file.id)}>
                {mode === 'live' ? '重试实时转发' : fallback.managed ? '通过房间服务实时转发' : '改用实时转发'}
              </button>
              <span>双方需在线，房间服务可读取文件内容，不暂存。</span>
            </>}
            {showOther && <details open={mode === 'turn'}>
              <summary>其他发送方式</summary>
              {fallback.turn && <button className="link-btn" onClick={() => fallback.turn?.(file.id)}>
                {fallback.managed ? '自定义 TURN' : mode === 'turn' ? '重试 TURN 中继' : '使用 TURN 中继'}
              </button>}
              {canStore && <>
                <button className="link-btn" onClick={() => fallback.store?.(file.id)}>上传到服务器暂存 24 小时</button>
                <span>暂存后，稍后加入房间的人也可以下载。</span>
              </>}
            </details>}
          </div>
        )}

        {status === 'pending' && (
          <div className="filecard-wait">
            {transfer?.waiting !== 'paused' && <IconSpinner width={14} height={14} />}
            {transfer?.waiting === 'paused' ? '对方已暂停' : transfer?.waiting === 'queued' ? '等待对方发送上一份文件…'
              : transfer?.waiting === 'preparing' ? '对方正在准备文件…'
              : transfer?.requestingTurn ? '正在申请免费中继…' : mode === 'turn' ? '正在连接 TURN 中继…' : mode === 'live' ? `准备${liveLabel}…`
              : transfer?.connectingVia === 'room' ? '正在准备加密转发，双方确认后才会发送…'
              : transfer?.connectingVia === 'akkio' ? '正在连接 Akkio 公共中转…'
              : transfer?.connectingVia === 'quic' ? '正在建立安全直连…'
              : transfer?.connectingVia ? '正在尝试通过临时专网连接…'
              : transfer?.retryingDirect ? '暂时没连上，正在自动重试…' : mine ? '正在连接对方的设备…' : '等待对方发送…'}
          </div>
        )}
      </div>

      {downloadActive ? (
        <div className="filecard-btn" title="正在下载"><IconSpinner width={18} height={18} /></div>
      ) : canDownload && transfer?.blobUrl ? (
        <a
          className="filecard-btn"
          href={transfer.blobUrl}
          download={file.name}
          title="保存文件"
          aria-label={`保存 ${file.name}`}
          onClick={() => onBlobSaved?.(file.id)}
        >
          <IconDownload width={18} height={18} />
        </a>
      ) : canDownload ? (
        <button className="filecard-btn" onClick={() => onDownload(file, transfer?.diskToken)}
          title={saveAs ? '另存为' : '保存文件'} aria-label={`${saveAs ? '另存为' : '保存'} ${file.name}`}>
          <IconDownload width={18} height={18} />
        </button>
      ) : status === 'done' ? (
        <div className="filecard-btn done" title="已完成">
          <IconCheck width={18} height={18} />
        </div>
      ) : null}
    </div>
  );
}
