import { useEffect, useState } from 'react';
import { formatBytes } from '@sendshuttle/shared';
import { DESKTOP_CONNECTION } from '../lib/env';
import { IconDownload, IconX } from './icons';

type Recovered = { name: string; size: number; token: string };

export default function RecoveredFiles() {
  const desktop = window.lumenDesktop;
  const [files, setFiles] = useState<Recovered[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [lastPath, setLastPath] = useState('');
  const fixed = DESKTOP_CONNECTION?.autoSave && DESKTOP_CONNECTION.downloadDir;

  useEffect(() => {
    let active = true;
    void desktop?.receiveRecovered?.().then(list => {
      if (active) setFiles(list.sort((a, b) => a.name.localeCompare(b.name)));
    }).catch(() => {
      if (active) setError('无法读取上次未保存的文件');
    });
    return () => { active = false; };
  }, [desktop]);

  if (!desktop || (!files.length && !open && !error)) return null;

  const save = async (selected?: Recovered) => {
    const list = selected ? [selected] : files;
    setError('');
    for (const [index, file] of list.entries()) {
      setBusy(`正在保存 ${index + 1} / ${list.length}`);
      try {
        const result = await desktop.receiveSave('recover', file.token, file.name, selected ? 'as' : 'quick');
        if (result.cancelled) break;
        setFiles(prev => prev.filter(f => f.token !== file.token));
        if (result.path) setLastPath(result.path);
      } catch (err) {
        setError(typeof err === 'string' ? err : '保存失败，可以点「另存为」选择其他文件夹。');
      }
    }
    setBusy('');
  };
  const close = () => {
    if (!busy) {
      setOpen(false);
      setError('');
    }
  };
  return <>
    {files.length ? <button className="recovery-notice" onClick={() => setOpen(true)} type="button">
      <IconDownload width={18} height={18} />上次有 {files.length} 个文件没保存<span>查看并保存</span>
    </button> : !open && <div className="notice danger">{error}</div>}
    {open && <div className="sheet-mask" onClick={close}>
      <section className="sheet recovery-sheet" role="dialog" aria-label="找回文件" aria-modal="true"
        onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape') close(); }}>
        <button type="button" className="sheet-close round-btn" onClick={close} disabled={!!busy} aria-label="关闭"><IconX /></button>
        <h2>{files.length ? '找回文件' : '已全部保存'}</h2>
        <p className="sheet-sub">{files.length
          ? '上次异常退出后，找到了最近 24 小时内接收完成的文件。请在退出应用前保存到本机。'
          : '现在可以正常退出应用。'}</p>
        {!!files.length && <ul>
          {files.map(file => <li key={file.token}>
            <div>{file.name}<small>{formatBytes(file.size)}</small></div>
            <button className="link-btn" type="button" disabled={!!busy} onClick={() => void save(file)}>另存为…</button>
          </li>)}
        </ul>}
        {error && <p className="notice danger" role="alert">{error}</p>}
        {lastPath && <button className="link-btn" type="button" disabled={!!busy}
          onClick={() => void desktop.openSaved?.(lastPath, 'folder').catch(() => setError('无法打开文件夹'))}>打开保存的文件夹</button>}
        <div className="sheet-actions">
          <button type="button" className="btn ghost" autoFocus disabled={!!busy} onClick={close}>{files.length ? '稍后处理' : '完成'}</button>
          {!!files.length && <button type="button" className="btn primary" disabled={!!busy} title={fixed || undefined}
            onClick={() => void save()}>{busy || (fixed ? '保存到指定目录' : '保存到下载文件夹')}</button>}
        </div>
      </section>
    </div>}
  </>;
}
