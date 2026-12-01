/** 中转通道：P2P 打不通时的兜底，走服务端 / Cloudflare R2 */
import { fileUrl, ORIGIN } from './env';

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

    xhr.onload = () => {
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

    xhr.onerror = () => reject(new Error('中转网络错误'));
    xhr.onabort = () => reject(new Error('已取消'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/** 直接下载（触发浏览器保存，移动端会交给系统下载器） */
export function downloadFile(path: string, name: string): void {
  const a = document.createElement('a');
  a.href = fileUrl(path);
  a.download = name || 'download';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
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
