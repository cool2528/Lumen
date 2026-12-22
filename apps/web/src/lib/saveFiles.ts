export type SaveOption = 'quick' | 'as' | { folder: FileSystemDirectoryHandle; blobUrl: string };

// The sender's display name is not a path. Leave room for a duplicate suffix
// and preserve a short extension on filesystems with a 255-byte name limit.
function fileParts(name: string) {
  const clean = name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').trim().replace(/[. ]+$/, '') || 'file';
  const ext = clean.match(/^.+(\.[^\.]{1,20})$/)?.[1] ?? '';
  const chars = Array.from(clean.slice(0, clean.length - ext.length));
  const encoder = new TextEncoder();
  while (encoder.encode(chars.join('') + ext).length > 240) chars.pop();
  return { stem: chars.join(''), ext };
}

export async function saveBlobInFolder(folder: FileSystemDirectoryHandle, name: string, blobUrl: string) {
  const { stem, ext } = fileParts(name);
  const response = await fetch(blobUrl);
  if (!response.ok || !response.body) throw new Error('接收的文件已失效，请让对方重新发送');
  for (let n = 0; n <= 9999; n++) {
    const candidate = stem + (n ? ' (' + n + ')' : '') + ext;
    try {
      await folder.getFileHandle(candidate);
      continue;
    } catch (err) {
      if (!(err instanceof DOMException)) throw err;
      if (err.name === 'TypeMismatchError') continue;
      if (err.name !== 'NotFoundError') throw err;
    }
    const file = await folder.getFileHandle(candidate, { create: true });
    await response.body.pipeTo(await file.createWritable());
    return;
  }
  throw new Error('同名文件过多，请选择其他目录');
}
