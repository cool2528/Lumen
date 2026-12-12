import { useState } from 'react';
import { copyText, IS_DESKTOP_APP } from '../lib/env';

/** 桌面壳不允许任意外链，复制官网地址供用户在浏览器打开。 */
export default function ServiceLink({ url, label }: { url: string; label: string }) {
  const [result, setResult] = useState('');
  if (!IS_DESKTOP_APP) {
    return <a className="link-btn" href={url} target="_blank" rel="noopener noreferrer">{label}</a>;
  }
  return (
    <button type="button" className="link-btn" title={url} onClick={async () => {
      try {
        await copyText(url);
        setResult('链接已复制，请在浏览器打开');
      } catch {
        setResult(url);
      }
    }}>{result || `复制${label}链接`}</button>
  );
}
