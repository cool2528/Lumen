import { useCallback, useEffect, useState } from 'react';
import { useLumen } from './lib/useLumen';
import Gate from './components/Gate';
import ChatView from './components/ChatView';

export type SharedPayload = {
  key: string;
  title: string;
  text: string;
  url: string;
  files: File[];
};

export default function App() {
  const lumen = useLumen();
  const [pendingShare, setPendingShare] = useState<SharedPayload | null>(null);

  // 系统「分享到 Lumen」：从 Service Worker 暂存的 Cache Storage 取回内容
  useEffect(() => {
    const key = new URLSearchParams(location.search).get('share');
    if (!key) return;
    void (async () => {
      try {
        const cache = await caches.open('lumen-share-v1');
        const metaRes = await cache.match(`/__lumen_share/${key}/meta.json`);
        if (!metaRes) return;
        const meta = await metaRes.json();
        const files: File[] = [];
        for (const f of meta.files || []) {
          const res = await cache.match(f.path);
          if (!res) continue;
          const blob = await res.blob();
          files.push(new File([blob], f.name, { type: f.type || blob.type }));
        }
        setPendingShare({
          key,
          title: meta.title || '',
          text: meta.text || '',
          url: meta.url || '',
          files,
        });
      } catch {
        /* 分享载荷损坏时静默忽略 */
      } finally {
        history.replaceState(null, '', '/');
      }
    })();
  }, []);

  const consumeShare = useCallback(() => setPendingShare(null), []);

  if (lumen.status === 'idle') {
    return (
      <Gate
        onEnter={lumen.connect}
        error={lumen.error}
        onClearError={lumen.clearError}
        shared={pendingShare}
      />
    );
  }

  return (
    <ChatView
      lumen={lumen}
      pendingShare={pendingShare}
      onShareConsumed={consumeShare}
    />
  );
}
