import { useCallback, useEffect, useState } from 'react';
import { useSendShuttle } from './lib/useSendShuttle';
import { applyTheme, initialTheme, type Theme } from './lib/theme';
import { IS_DESKTOP_APP } from './lib/env';
import Gate from './components/Gate';
import ChatView from './components/ChatView';
import TitleBar from './components/TitleBar';

export type SharedPayload = {
  key: string;
  title: string;
  text: string;
  url: string;
  files: File[];
};

export default function App() {
  const lumen = useSendShuttle();
  const [pendingShare, setPendingShare] = useState<SharedPayload | null>(null);
  const [theme, setTheme] = useState<Theme>(() => initialTheme());

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  // 系统「分享到 SendShuttle」：从 Service Worker 暂存的 Cache Storage 取回内容
  useEffect(() => {
    const key = new URLSearchParams(location.search).get('share');
    if (!key) return;
    void (async () => {
      try {
        const cache = await caches.open('lumen-share-v1');
        const metaPath = `/__lumen_share/${key}/meta.json`;
        const metaRes = await cache.match(metaPath);
        if (!metaRes) return;
        const meta = await metaRes.json();
        const files: File[] = [];
        for (const f of meta.files || []) {
          const res = await cache.match(f.path);
          if (!res) continue;
          const blob = await res.blob();
          files.push(new File([blob], f.name, { type: f.type || blob.type }));
          await cache.delete(f.path).catch(() => {});
        }
        await cache.delete(metaPath).catch(() => {});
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

  const inRoom = lumen.status !== 'idle';

  return (
    <div className={`app-shell${IS_DESKTOP_APP ? ' is-desktop' : ''}`}>
      {IS_DESKTOP_APP && (
        <TitleBar theme={theme} onToggleTheme={toggleTheme} room={inRoom ? lumen.room : undefined} />
      )}
      {inRoom ? (
        <ChatView
          lumen={lumen}
          pendingShare={pendingShare}
          onShareConsumed={consumeShare}
          theme={theme}
          onToggleTheme={toggleTheme}
          onThemeChange={setTheme}
        />
      ) : (
        <Gate
          onEnter={lumen.connect}
          error={lumen.error}
          onClearError={lumen.clearError}
          shared={pendingShare}
          theme={theme}
          onToggleTheme={toggleTheme}
          onThemeChange={setTheme}
        />
      )}
    </div>
  );
}
