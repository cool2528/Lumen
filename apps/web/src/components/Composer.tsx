import { useEffect, useRef, useState } from 'react';
import { formatBytes } from '@lumen/shared';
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
  onSend: (text: string) => void;
  onFiles: (files: SendFile[]) => Promise<void>;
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
  nativeEnabled,
  onFileError,
  onTyping,
  online,
  room,
  pendingShare,
  onShareConsumed,
}: Props) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  // 选文件先攒在待发送条里确认后再发（粘贴/拖拽仍是直发，意图明确）
  const [staged, setStaged] = useState<SendFile[]>([]);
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

  /* 草稿按房间存：进入房间恢复、输入即存、发送后清空（避免切换房间时旧文本覆盖新房间草稿） */
  const loadedRoomRef = useRef(room);
  useEffect(() => {
    loadedRoomRef.current = room;
    setText(getDraft(room));
  }, [room]);
  useEffect(() => {
    if (loadedRoomRef.current !== room) return;
    setDraft(room, text);
  }, [room, text]);

  /* 系统分享内容：进入房间后自动发出 */
  useEffect(() => {
    if (!online || !pendingShare) return;
    const run = async () => {
      setBusy(true);
      try {
        if (pendingShare.files.length) await onFiles(pendingShare.files);
        else if (pendingShare.text) onSend(pendingShare.text);
      } finally {
        setBusy(false);
        onShareConsumed();
      }
    };
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, pendingShare]);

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

  const flushStaged = async (files: SendFile[]) => {
    if (!files.length) return;
    setBusy(true);
    try {
      await onFiles(files);
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    const body = text.trim();
    const files = staged;
    if (!body && !files.length) return;
    if (body) {
      onSend(body);
      setText('');
      setDraft(room, '');
    }
    if (files.length) {
      setStaged([]);
      void flushStaged(files);
    }
    requestAnimationFrame(resize);
  };

  /** 粘贴直发（保留旧路径） */
  const pickFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    await flushStaged(Array.from(list));
    if (fileRef.current) fileRef.current.value = '';
    if (camRef.current) camRef.current.value = '';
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
      setStaged((prev) => {
        const merged = [...prev];
        for (const f of incoming) {
          if (!merged.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) merged.push(f);
        }
        return merged;
      });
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
          <div className="attach-chips">
            {staged.map((f, i) => (
              <span className="attach-chip" key={`${f.name}-${f.lastModified}-${i}`}>
                <IconFile width={14} height={14} />
                <span className="attach-name" title={f.name}>{f.name}</span>
                <span className="attach-size">{formatBytes(f.size)}</span>
                <button
                  type="button"
                  className="attach-remove"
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
          <button type="button" className="link-btn attach-clear" onClick={() => {
            staged.forEach(releaseSource);
            setStaged([]);
          }} disabled={busy}>
            清空
          </button>
          <button
            type="button"
            className="btn primary attach-send"
            onClick={() => {
              const files = staged;
              setStaged([]);
              void flushStaged(files);
            }}
            disabled={!online || busy}
          >
            发送 ({staged.length})
          </button>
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
            placeholder={online ? '说点什么，或直接粘贴文件…' : '连接中…'}
            onChange={(e) => {
              setText(e.target.value);
              onTyping();
            }}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files || []);
              if (files.length) {
                e.preventDefault();
                void pickFiles(e.clipboardData.files);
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
          disabled={!online || (!text.trim() && !staged.length)}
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
