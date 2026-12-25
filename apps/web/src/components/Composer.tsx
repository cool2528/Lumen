import { useEffect, useRef, useState } from 'react';
import { formatBytes, INLINE_LIMIT, isImageMime, type Peer } from '@sendshuttle/shared';
import { MAX_STORAGE_RELAY } from '../lib/useSendShuttle';
import type { SharedPayload } from '../App';
import { getDraft, setDraft } from '../lib/session';
import { pickedFile, releaseSource, type SendFile } from '../lib/fileSource';
import { IconCamera, IconClip, IconEmoji, IconFile, IconSend, IconSpinner, IconX } from './icons';

const EMOJIS = [
  '😀', '😁', '😂', '🤣', '😊', '😍', '😘', '😎', '🤔', '😐',
  '😴', '😷', '🥳', '😭', '😡', '🥹', '😅', '🫠', '🤫', '👀',
  '👍', '👎', '👏', '🙏', '💪', '👌', '✌️', '🤝', '❤️', '💔',
  '🔥', '💯', '🎉', '✨', '💡', '☕', '🍺', '🌹', '🐶', '🐱',
  '🚀', '✅', '❌', '❓', '❗', '💤', '💢', '👋', '🫶', '🎂',
];

type Props = {
  onSend: (text: string) => boolean;
  onFiles: (files: SendFile[], selected: Peer[], mode: 'p2p' | 'relay') => Promise<void>;
  onChatImage: (file: SendFile) => Promise<boolean>;
  staged: SendFile[];
  setStaged: React.Dispatch<React.SetStateAction<SendFile[]>>;
  recipients: Peer[];
  tailnet: boolean;
  locked: boolean;
  onInvite: () => void;
  nativeEnabled: boolean;
  onFileError: (message: string) => void;
  onTyping: () => void;
  online: boolean;
  room: string;
  pendingShare: SharedPayload | null;
  onShareConsumed: () => void;
};

export default function Composer({
  onSend,
  onFiles,
  onChatImage,
  staged,
  setStaged,
  recipients,
  onInvite,
  locked,
  tailnet,
  nativeEnabled,
  onFileError,
  onTyping,
  online,
  room,
  pendingShare,
  onShareConsumed,
}: Props) {
  const [text, setText] = useState(() => getDraft(room));
  const [busy, setBusy] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const alone = recipients.length === 0;
  const totalBytes = staged.reduce((sum, file) => sum + file.size, 0);
  const canStore = alone && !tailnet && staged.every(file => file.size <= MAX_STORAGE_RELAY);
  const canPost = !alone && !tailnet && staged.length === 1 && staged[0].size <= INLINE_LIMIT && isImageMime(staged[0].type);
  const recipientNames = recipients.map(peer => peer.name).join('、');
  const largest = staged.reduce((size, file) => Math.max(size, file.size), 0);
  const limited = recipients.filter(peer => peer.receiveLimit != null && largest > peer.receiveLimit);
  const maxSize = recipients.reduce((max, peer) => Math.max(max, peer.receiveLimit ?? Infinity), 0);
  const held = alone ? [] : staged.filter(file => file.size > maxSize);
  const blocked = held.length > 0 && held.length === staged.length;
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const emojiWrapRef = useRef<HTMLDivElement>(null);

  /* 表情面板：点击外部或 Esc 关闭（点表情本身保持打开，可连续插入） */
  useEffect(() => {
    if (!emojiOpen) return;
    const onDown = (e: MouseEvent) => {
      if (emojiWrapRef.current && !emojiWrapRef.current.contains(e.target as Node)) setEmojiOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEmojiOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [emojiOpen]);

  const resize = () => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  };

  useEffect(resize, [text]);

  useEffect(() => { setDraft(room, text); }, [room, text]);

  // 系统分享只预填，避免进错房间或网络重连时重复发出。
  const imported = useRef<string | null>(null);
  useEffect(() => {
    if (!online || !pendingShare || pendingShare.key === imported.current) return;
    imported.current = pendingShare.key;
    const { files, text, url, title } = pendingShare;
    if (files.length) setStaged(previous => [...previous, ...files]);
    const body = [text, url && !text.includes(url) ? url : ''].filter(Boolean).join('\n') || (!files.length && title);
    if (body) setText(previous => previous ? previous + '\n' + body : body);
    onShareConsumed();
  }, [online, pendingShare, onShareConsumed, setStaged]);

  const insertEmoji = (emoji: string) => {
    const el = areaRef.current;
    if (!el) {
      setText((t) => t + emoji);
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? start;
    setText(text.slice(0, start) + emoji + text.slice(end));
    onTyping();
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + emoji.length;
      el.setSelectionRange(pos, pos);
      resize();
    });
  };

  const sendStaged = async (mode: 'p2p' | 'relay' | 'inline' = 'p2p') => {
    if (!online || busy || !staged.length || (mode === 'p2p' && blocked)) return;
    if (mode === 'p2p' && alone) {
      if (locked) onFileError('请先解锁房间，再邀请另一台设备。');
      else onInvite();
      return;
    }
    setBusy(true);
    try {
      if (mode === 'inline') {
        if (await onChatImage(staged[0])) setStaged(prev => prev.slice(1));
      } else {
        setStaged(held);
        await onFiles(held.length ? staged.filter(file => file.size <= maxSize) : staged, recipients, mode);
      }
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    if (!online || ((busy || blocked) && staged.length)) return;
    if (staged.length && alone) {
      void sendStaged();
      return;
    }
    const body = text.trim();
    if (body) {
      if (!onSend(body)) return;
      setText('');
    }
    if (staged.length) void sendStaged();
    requestAnimationFrame(resize);
  };

  /** 选择器选文件：先攒入待发送条，可逐个移除，点发送才发出 */
  const chooseFiles = async () => {
    const bridge = window.lumenDesktop?.transport;
    if (!nativeEnabled || !bridge) return fileRef.current?.click();
    try {
      const files = (await bridge.pick()).map(pickedFile);
      if (files.length) setStaged(previous => [...previous, ...files]);
    } catch (error) {
      onFileError(typeof error === 'string' ? error : '无法读取所选文件，请重新选择');
    }
  };

  const stageFiles = (list: FileList | null) => {
    if (list?.length) {
      const incoming = Array.from(list);
      setStaged(previous => [...previous, ...incoming]);
    }
    if (fileRef.current) fileRef.current.value = '';
    if (camRef.current) camRef.current.value = '';
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法组合期间的回车不发送
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="composer">
      {staged.length > 0 && (
        <div className="attach-bar" aria-label="待发送附件">
          <div className="attach-meta" role="status">
            <strong title={recipientNames}>{!online ? '等待网络恢复' : alone ? '等对方加入，文件仍在本机'
              : `发给${recipients.length > 1 ? ' ' + recipients.length + ' 人' : ''} · ${recipientNames}`}</strong>
            <span>{staged.length} 个文件 · {formatBytes(totalBytes)}</span>
          </div>
          {limited.length > 0 && <div className="attach-limit" role="alert">
            {limited.map(peer => `${peer.name}（上限 ${formatBytes(peer.receiveLimit!)}）`).join('、')} 无法接收较大的附件。
            {blocked ? '文件已留在这里，请让对方用桌面端重新加入。'
              : held.length ? `有 ${held.length} 个文件超出所有人的上限，会留在这里。` : '大文件只会送达能接收的成员。'}
          </div>}
          <div className="attach-chips">
            {staged.map((f, i) => (
              <span className="attach-chip" key={`${f.name}-${f.lastModified}-${i}`}>
                <IconFile width={14} height={14} />
                <span className="attach-name" title={f.name}>{f.name}</span>
                <span className="attach-size">{formatBytes(f.size)}{!alone && f.size > maxSize && ' · 超出上限'}</span>
                <button
                  type="button"
                  className="attach-remove" disabled={busy}
                  onClick={() => {
                    releaseSource(f);
                    setStaged((prev) => prev.filter((_, j) => j !== i));
                  }}
                  aria-label={`移除 ${f.name}`}
                  title="移除"
                >
                  <IconX width={12} height={12} />
                </button>
              </span>
            ))}
          </div>
          <div className="attach-actions">
            <button type="button" className="link-btn attach-clear" onClick={() => {
              staged.forEach(releaseSource);
              setStaged([]);
            }} disabled={busy}>清空</button>
            <button type="button" className="btn primary attach-send" onClick={() => void sendStaged()} disabled={!online || busy || blocked}>
              {alone ? '邀请对方加入' : held.length && !blocked ? `先发送 ${staged.length - held.length} 个`
                : text.trim() ? '仅发附件' : `发送 (${staged.length})`}
            </button>
          </div>
          {canStore && <div className="attach-option">
            <span>对方稍后才能来？</span>
            <button type="button" className="link-btn" disabled={!online || busy}
              onClick={() => void sendStaged('relay')}>上传到服务器暂存 24 小时</button>
          </div>}
          {canPost && <div className="attach-option">
            <button type="button" className="link-btn" disabled={!online || busy}
              onClick={() => void sendStaged('inline')}>作为聊天图片发送（经过服务器）</button>
          </div>}
        </div>
      )}
      <div className="composer-inner">
        <button
          className="round-btn"
          onClick={() => void chooseFiles()}
          disabled={!online}
          title={busy ? '文件发送中，可继续选择文件' : '发送文件'}
          aria-label="发送文件"
        >
          {busy ? <IconSpinner width={20} height={20} /> : <IconClip />}
        </button>

        <button
          className="round-btn mobile-only"
          onClick={() => camRef.current?.click()}
          disabled={!online}
          title="拍照发送"
          aria-label="拍照发送"
        >
          <IconCamera />
        </button>

        <div className="emoji-wrap" ref={emojiWrapRef}>
          <button
            type="button"
            className={`round-btn${emojiOpen ? ' active' : ''}`}
            onClick={() => setEmojiOpen((v) => !v)}
            disabled={!online}
            title="表情"
            aria-label="表情"
            aria-expanded={emojiOpen}
          >
            <IconEmoji />
          </button>
          {emojiOpen && (
            <div className="emoji-panel" role="dialog" aria-label="表情面板">
              {EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  className="emoji-item"
                  onClick={() => insertEmoji(emoji)}
                  aria-label={`插入表情 ${emoji}`}
                >
                  {emoji}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="input-shell">
          <textarea
            ref={areaRef}
            className="composer-input"
            value={text}
            rows={1}
            placeholder={online ? '消息或粘贴文件…' : '连接中…'}
            onChange={(e) => {
              setText(e.target.value);
              onTyping();
            }}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files || []);
              if (files.length) {
                e.preventDefault();
                stageFiles(e.clipboardData.files);
              }
            }}
            disabled={!online}
            enterKeyHint="send"
            autoComplete="off"
          />
        </div>

        <button
          className={`send-btn ${text.trim() || staged.length ? 'active' : ''}`}
          onClick={submit}
          disabled={!online || ((busy || blocked) && !!staged.length) || (!text.trim() && (!staged.length || alone))}
          title="发送"
          aria-label="发送"
        >
          <IconSend />
        </button>
      </div>

      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={(e) => stageFiles(e.target.files)}
      />
      <input
        ref={camRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => stageFiles(e.target.files)}
      />
    </div>
  );
}
