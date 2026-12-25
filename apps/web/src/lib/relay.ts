/** 小文件中转通道：本地服务或 Cloudflare KV。 */
import { fileUrl, ORIGIN } from './env';
import { BROWSER_RECEIVE_LIMIT } from '@sendshuttle/shared';

export type UploadResult = {
  id: string;
  name: string;
  size: number;
  mime: string;
  url: string;
};

/**
 * 带进度回调的上传。
 * 用 XHR 是因为 fetch() 目前无法观测上传进度。
 */
export function uploadFile(
  file: File,
  onProgress?: (sent: number, total: number) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('已取消')); return; }
    const xhr = new XMLHttpRequest();
    const qs = new URLSearchParams({ name: file.name || 'file', mime: file.type || '' });
    xhr.open('POST', fileUrl(`/api/upload?${qs.toString()}`), true);
    xhr.setRequestHeader('x-lumen-name', encodeURIComponent(file.name || 'file'));
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');

    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      };
    }

    const abort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadResult);
        } catch {
          reject(new Error('中转响应解析失败'));
        }
      } else {
        let msg = `中转失败 (${xhr.status})`;
        try {
          const body = JSON.parse(xhr.responseText);
          if (body?.error === 'payload-too-large') msg = '文件超出中转上限，请改走 P2P 或压缩后重试';
        } catch {
          /* ignore */
        }
        reject(new Error(msg));
      }
    };

    xhr.onerror = () => { cleanup(); reject(new Error('中转网络错误')); };
    xhr.onabort = () => { cleanup(); reject(new Error('已取消')); };
    signal?.addEventListener('abort', abort, { once: true });
    xhr.send(file);
  });
}

/** 浏览器端先读取中转文件并显示进度，再交给系统保存。 */
export async function downloadFile(path: string, name: string, size: number, onProgress?: (received: number, total: number) => void): Promise<void> {
  if (size > BROWSER_RECEIVE_LIMIT) throw new Error('浏览器端下载上限为 200 MiB，请使用桌面端下载');
  let response: Response;
  try {
    response = await fetch(fileUrl(path), { cache: 'no-store' });
  } catch {
    throw new Error('下载网络错误，请检查连接后重试');
  }
  if (!response.ok) {
    if (response.status === 404) throw new Error('文件不存在、尚未同步或已过期，请稍后重试');
    throw new Error(`下载失败（${response.status}）`);
  }
  if (!response.body) throw new Error('下载响应为空');
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > size) throw new Error('文件大小与消息不一致');
      chunks.push(value.slice().buffer as ArrayBuffer);
      onProgress?.(received, size);
    }
  } finally {
    reader.releaseLock();
  }
  if (received !== size) throw new Error('文件数据不完整，请重试');
  const objectUrl = URL.createObjectURL(new Blob(chunks, { type: response.headers.get('content-type') || 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = name || 'download';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

/** 读取服务端配置 */
export async function fetchInfo(): Promise<any | null> {
  try {
    if (!ORIGIN) return null;
    const res = await fetch(fileUrl('/api/info'), { headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
