import { useEffect, useRef, useState } from 'react';
import type { SharedPayload } from '../App';
import { IconCamera, IconClip, IconSend, IconSpinner } from './icons';

type Props = {
  onSend: (text: string) => void;
  onFiles: (files: File[]) => Promise<void>;
  onTyping: () => void;
  online: boolean;
  pendingShare: SharedPayload | null;
  onShareConsumed: () => void;
};

export default function Composer({
  onSend,
  onFiles,
  onTyping,
  online,
  pendingShare,
  onShareConsumed,
}: Props) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);

  const resize = () => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  };

  useEffect(resize, [text]);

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

  const submit = () => {
    const body = text.trim();
    if (!body) return;
    onSend(body);
    setText('');
    requestAnimationFrame(resize);
  };

  const pickFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setBusy(true);
    try {
      await onFiles(Array.from(list));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
      if (camRef.current) camRef.current.value = '';
    }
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
      <div className="composer-inner">
        <button
          className="round-btn"
          onClick={() => fileRef.current?.click()}
          disabled={!online || busy}
          title="发送文件"
          aria-label="发送文件"
        >
          {busy ? <IconSpinner width={20} height={20} /> : <IconClip />}
        </button>

        <button
          className="round-btn mobile-only"
          onClick={() => camRef.current?.click()}
          disabled={!online || busy}
          title="拍照发送"
          aria-label="拍照发送"
        >
          <IconCamera />
        </button>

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
          className={`send-btn ${text.trim() ? 'active' : ''}`}
          onClick={submit}
          disabled={!online || !text.trim()}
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
        onChange={(e) => void pickFiles(e.target.files)}
      />
      <input
        ref={camRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => void pickFiles(e.target.files)}
      />
    </div>
  );
}
