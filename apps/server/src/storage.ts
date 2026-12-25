/**
 * 中转文件存储 — 流式落盘 + sidecar 元数据 + TTL 清理
 *
 * 目录结构：
 *   <data>/files/<id>        原始字节
 *   <data>/files/<id>.json   元数据 { id, name, size, mime, ts }
 */
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { randomId } from '@sendshuttle/shared';

export type StoredFile = {
  id: string;
  name: string;
  size: number;
  mime: string;
  ts: number;
};

const SAFE_ID = /^[a-z0-9]{8,40}$/;

export class FileStore {
  readonly root: string;
  private readonly dir: string;

  constructor(root: string) {
    this.root = root;
    this.dir = path.join(root, 'files');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
  }

  static isValidId(id: string): boolean {
    return SAFE_ID.test(id);
  }

  blobPath(id: string): string {
    if (!FileStore.isValidId(id)) throw new Error('invalid id');
    return path.join(this.dir, id);
  }

  private metaPath(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  /** 把请求体流式写入磁盘，超限即中断并清理 */
  async save(stream: Readable, opts: {
    name: string;
    mime: string;
    limit: number;
  }): Promise<StoredFile> {
    const id = randomId(20);
    const target = this.blobPath(id);
    let size = 0;
    let aborted = false;

    const out = createWriteStream(target, { flags: 'wx' });
    const guard = new Transform({
      transform(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null, c?: Buffer) => void) {
        size += chunk.length;
        if (size > opts.limit) {
          aborted = true;
          cb(new Error('payload-too-large'));
          return;
        }
        cb(null, chunk);
      },
    });

    try {
      await pipeline(stream, guard, out);
    } catch (err) {
      await fs.rm(target, { force: true }).catch(() => {});
      throw err;
    }

    if (aborted) {
      await fs.rm(target, { force: true }).catch(() => {});
      throw new Error('payload-too-large');
    }

    const meta: StoredFile = {
      id,
      name: sanitizeName(opts.name),
      size,
      mime: opts.mime || 'application/octet-stream',
      ts: Date.now(),
    };
    await fs.writeFile(this.metaPath(id), JSON.stringify(meta), 'utf8');
    return meta;
  }

  async meta(id: string): Promise<StoredFile | null> {
    if (!FileStore.isValidId(id)) return null;
    try {
      const raw = await fs.readFile(this.metaPath(id), 'utf8');
      return JSON.parse(raw) as StoredFile;
    } catch {
      return null;
    }
  }

  /** 删除过期文件，返回删除数量 */
  async sweep(ttlMs: number): Promise<number> {
    let removed = 0;
    const now = Date.now();
    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch {
      return 0;
    }
    const knownIds = new Set<string>();
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const id = entry.slice(0, -5);
      if (!FileStore.isValidId(id)) continue;
      knownIds.add(id);
      const meta = await this.meta(id);
      if (!meta) {
        await fs.rm(this.metaPath(id), { force: true }).catch(() => {});
        await fs.rm(this.blobPath(id), { force: true }).catch(() => {});
        removed++;
        continue;
      }
      if (now - meta.ts > ttlMs) {
        await fs.rm(this.blobPath(id), { force: true }).catch(() => {});
        await fs.rm(this.metaPath(id), { force: true }).catch(() => {});
        removed++;
      }
    }
    // 清理没有对应 .json 元数据且已超过 TTL 的孤立 blob
    for (const entry of entries) {
      if (entry.endsWith('.json') || knownIds.has(entry) || !FileStore.isValidId(entry)) continue;
      try {
        const st = await fs.stat(this.blobPath(entry));
        if (now - st.mtimeMs > ttlMs) {
          await fs.rm(this.blobPath(entry), { force: true }).catch(() => {});
          removed++;
        }
      } catch {
        /* ignore */
      }
    }
    return removed;
  }

  async stats(): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    try {
      const entries = await fs.readdir(this.dir);
      for (const e of entries) {
        if (e.endsWith('.json')) continue;
        files++;
        try {
          const st = await fs.stat(path.join(this.dir, e));
          bytes += st.size;
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    return { files, bytes };
  }
}

export function sanitizeName(name: string): string {
  const base = path.basename(String(name || 'file'));
  // 去掉控制字符与 Windows 保留字符
  const cleaned = base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return (cleaned || 'file').slice(0, 180);
}
