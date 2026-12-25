import { useEffect, useMemo, useState } from 'react';
import { DESKTOP_CONNECTION } from '../lib/env';
import type { useSendShuttle } from '../lib/useSendShuttle';
import { IconDownload, IconSpinner } from './icons';

type SendShuttle = ReturnType<typeof useSendShuttle>;
type Exit = { run: () => void; afterSave?: boolean; settings?: boolean };

export function useRoomFiles(lumen: SendShuttle, staged: number) {
  const { downloads, transfers } = lumen;
  const unsaved = useMemo(() => Object.values(transfers).filter(t =>
    t.dir === 'in' && t.status === 'done' && (t.diskToken || t.blobUrl) && downloads[t.id]?.status !== 'done'
  ), [transfers, downloads]);
  const [batch, setBatch] = useState('');
  const [error, setError] = useState('');
  const [exit, setExit] = useState<Exit>();
  const busy = !!batch || Object.values(downloads).some(d => d.status === 'starting' || d.status === 'active');
  const active = Object.values(transfers).filter(t => t.status === 'pending' || t.status === 'active').length;
  const count = unsaved.length;
  const atRisk = !!(count || active || staged || busy);
  const desktop = !!unsaved[0]?.diskToken;
  const folder = DESKTOP_CONNECTION?.autoSave && DESKTOP_CONNECTION.downloadDir;
  const destination = folder ? '指定目录' : '下载文件夹';
  const canSaveAll = desktop || (count > 1 && !!window.showDirectoryPicker);

  useEffect(() => { if (!count) setError(''); }, [count]);

  useEffect(() => {
    if (!atRisk) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [atRisk]);

  // Recheck the latest room state. A file may have arrived during a long copy.
  useEffect(() => {
    if (!exit?.afterSave || busy) return;
    if (atRisk) setExit({ ...exit, afterSave: false });
    else {
      setExit(undefined);
      exit.run();
    }
  }, [exit, busy, atRisk]);

  const requestLeave = (run: () => void, settings = false) => {
    if (atRisk) setExit({ run, settings });
    else run();
  };

  const saveAll = async (leave = false) => {
    setError('');
    let dir: FileSystemDirectoryHandle | undefined;
    if (!desktop) {
      try {
        dir = await window.showDirectoryPicker!({ mode: 'readwrite', startIn: 'downloads' });
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) setError('无法使用这个文件夹，请换一个或逐个保存。');
        return;
      }
    }
    let failed = 0;
    for (const [index, file] of unsaved.entries()) {
      setBatch(`正在保存 ${index + 1} / ${count}`);
      const ok = await lumen.saveFile(file, file.diskToken,
        dir && file.blobUrl ? { folder: dir, blobUrl: file.blobUrl } : 'quick');
      if (!ok) failed++;
    }
    setBatch('');
    if (failed) setError(`有 ${failed} 个文件未保存，请重试或单独保存。`);
    else if (leave) setExit(prev => prev && { ...prev, afterSave: true });
  };

  const label = desktop ? `${count > 1 ? '全部' : ''}保存到${destination}` : '选文件夹保存全部';
  const bar = (count > 0 || batch) && (
    <div className="save-bar">
      <span role="status">{batch ? <><IconSpinner width={15} height={15} />{batch}</> :
        error || `${count} 个文件待保存`}</span>
      {canSaveAll || batch ? (
        <button type="button" className="btn primary" disabled={busy} title={folder || undefined}
          onClick={() => void saveAll()}><IconDownload width={15} height={15} />{batch ? '保存中' : label}</button>
      ) : (
        <a className="btn primary" href={unsaved[0].blobUrl} download={unsaved[0].name}
          title={unsaved[0].name} onClick={() => lumen.markBlobSaved(unsaved[0].id)}>
          <IconDownload width={15} height={15} />{count > 1 ? '保存下一份' : '保存文件'}
        </a>
      )}
    </div>
  );

  const prompt = exit && (
    <div className="sheet-mask leave-mask" onClick={() => { if (!batch) setExit(undefined); }}>
      <section role="dialog" aria-modal="true" aria-label="离开房间前" className="sheet leave-sheet"
        onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape' && !batch) setExit(undefined); }}>
        <h2>{busy ? '正在保存，请稍候' : count ? '还有文件没保存' : '现在离开房间？'}</h2>
        {count > 0 && <p>离开后，{count} 个没保存的文件将无法再从这里下载。</p>}
        {active > 0 && <p>{active} 个传输将中断。</p>}
        {staged > 0 && <p>{staged} 个待发送附件将从列表移除，原文件不受影响。</p>}
        {error && count > 0 && <p className="notice danger">{error}</p>}
        {batch && <p role="status">{batch}</p>}
        {count > 0 && canSaveAll && !busy && (
          <button className="btn primary" type="button" onClick={() => void saveAll(!active && !staged && !exit.settings)}
            title={folder || undefined}>
            {label}{!active && !staged && !exit.settings && '并离开'}
          </button>
        )}
        <div className="sheet-actions">
          <button type="button" className="btn ghost" autoFocus disabled={!!batch}
            onClick={() => setExit(undefined)}>留在房间</button>
          <button type="button" className="btn ghost" disabled={busy}
            onClick={() => { setExit(undefined); exit.run(); }}>
            {exit.settings ? '应用设置并离开' : atRisk ? '仍然离开' : '离开房间'}
          </button>
        </div>
      </section>
    </div>
  );
  return { bar, prompt, requestLeave };
}
