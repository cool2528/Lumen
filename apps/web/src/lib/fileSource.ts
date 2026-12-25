import { guessMime, randomId } from '@sendshuttle/shared';

export type FileToken = { token: string; name: string; size: number };
export type SendFile = File | (FileToken & { type: string; lastModified: number });

export function pickedFile(file: FileToken): SendFile {
  return { ...file, lastModified: Date.now(), type: guessMime(file.name) };
}

const staged = new WeakMap<File, { token: Promise<string>; controller: AbortController }>();

export function releaseSource(file: SendFile): void {
  const bridge = window.lumenDesktop?.transport;
  const entry = 'token' in file ? undefined : staged.get(file);
  const token = 'token' in file ? Promise.resolve(file.token) : entry?.token;
  entry?.controller.abort();
  if (!('token' in file)) staged.delete(file);
  if (bridge && token) void token.then(token => bridge.command({ op: 'release', token })).catch(() => {});
}

// HTML 输入或剪贴板没有可交给 SDK 的路径。仅当文件确实需要走原生通道时，
// 一次暂存供同一房间内的多个原生接收方共享。优先让系统直接流式读取 Blob。
export async function nativeToken(file: SendFile): Promise<string> {
  if ('token' in file) return file.token;
  const existing = staged.get(file);
  if (existing) return existing.token;
  const desktop = window.lumenDesktop!;
  const controller = new AbortController();
  const pending = (async () => {
    if (file.size >= 512 * 1024 && desktop.transport?.upload) {
      const source = await desktop.transport.upload(file, controller.signal);
      if (source) return source.token;
      controller.signal.throwIfAborted();
    }
    const result = await desktop.receiveStart({ id: 'source-' + randomId(20), size: file.size });
    const token = typeof result === 'string' ? result : result.token;
    try {
      for (let offset = 0; offset < file.size; offset += 1024 * 1024) {
        controller.signal.throwIfAborted();
        await desktop.receiveWrite(token, await file.slice(offset, offset + 1024 * 1024).arrayBuffer());
      }
      controller.signal.throwIfAborted();
      await desktop.receiveFinish(token);
      controller.signal.throwIfAborted();
      return (await desktop.transport!.stage(token)).token;
    } catch (error) {
      await desktop.receiveDiscard(token).catch(() => {});
      throw error;
    }
  })().catch(error => {
    if (staged.get(file)?.controller === controller) staged.delete(file);
    throw error;
  });
  staged.set(file, { token: pending, controller });
  return pending;
}

export function sourceStream(file: SendFile, offset: number, end = file.size): ReadableStream<Uint8Array<ArrayBuffer>> {
  if (!('token' in file)) return (offset || end !== file.size ? file.slice(offset, end) : file).stream();
  const transport = window.lumenDesktop!.transport!;
  return new ReadableStream({
    async pull(controller) {
      if (offset === end) return controller.close();
      const length = Math.min(end - offset, 1024 * 1024);
      const bytes = await transport.read(file.token, offset, length);
      if (bytes.byteLength !== length) throw new Error('源文件已变化，请重新选择');
      offset += length;
      controller.enqueue(new Uint8Array(bytes));
    },
  });
}

// 仅用于已有大小上限的内嵌图片与手选暂存。直连和实时转发始终流式读取。
export async function smallWebFile(file: SendFile): Promise<File> {
  if (!('token' in file)) return file;
  const blob = await new Response(sourceStream(file, 0)).blob();
  return new File([blob], file.name, { type: file.type });
}
