/**
 * 递归提取拖拽进窗口的文件与文件夹中的所有真实文件。
 * 过滤常见系统垃圾文件（.DS_Store / Thumbs.db / desktop.ini），
 * 在不支持 webkitGetAsEntry 的环境下自动降级到 dataTransfer.files。
 */

const IGNORED_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const MAX_DEPTH = 12;
const MAX_FILES = 500;

function isIgnored(name: string): boolean {
  return IGNORED_NAMES.has(name.toLowerCase());
}

function readAllEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve) => {
    const out: FileSystemEntry[] = [];
    const next = () => {
      reader.readEntries(
        (batch) => {
          if (!batch.length) {
            resolve(out);
            return;
          }
          out.push(...batch);
          next();
        },
        () => resolve(out),
      );
    };
    next();
  });
}

async function walkEntry(entry: FileSystemEntry, depth: number, acc: File[]): Promise<void> {
  if (acc.length >= MAX_FILES || depth > MAX_DEPTH) return;
  if (entry.isFile) {
    if (isIgnored(entry.name)) return;
    await new Promise<void>((resolve) => {
      (entry as FileSystemFileEntry).file(
        (file) => {
          if (acc.length < MAX_FILES) acc.push(file);
          resolve();
        },
        () => resolve(),
      );
    });
    return;
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const children = await readAllEntries(reader);
    for (const child of children) {
      if (acc.length >= MAX_FILES) break;
      await walkEntry(child, depth + 1, acc);
    }
  }
}

export async function extractDroppedFiles(dt: DataTransfer | null): Promise<File[]> {
  if (!dt) return [];
  const items = Array.from(dt.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter((entry): entry is FileSystemEntry => entry !== null);

  if (entries.length > 0) {
    const files: File[] = [];
    for (const entry of entries) {
      if (files.length >= MAX_FILES) break;
      await walkEntry(entry, 0, files);
    }
    return files;
  }

  return Array.from(dt.files || []).filter((f) => !isIgnored(f.name));
}
