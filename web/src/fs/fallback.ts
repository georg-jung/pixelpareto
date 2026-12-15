/**
 * Fallback for browsers without `showDirectoryPicker` (Firefox, Safari):
 * inputs come from `<input type=file webkitdirectory>` or a drop, and each
 * JPEG is *offered* as a download in turn. Whether and where
 * it is saved is up to the browser (it may ask, block repeated downloads or
 * rename on conflicts), so the app never counts it as written. Never zipped:
 * a batch can be many gigabytes.
 */

import type { CleanupResult, DirectoryAdapter, DirListing, DirPath, WriteOptions } from './types';

export interface RelativeFile {
  /** Path segments below the chosen folder, the last one being the file name. */
  segments: string[];
  file: File;
}

export type Downloader = (name: string, bytes: ArrayBuffer, signal?: AbortSignal) => void | Promise<void>;

const DOWNLOAD_INTERVAL_MS = 250;
const URL_LIFETIME_MS = 60_000;
interface PendingDownload {
  name: string;
  blob: Blob;
  signal?: AbortSignal;
  resolve(): void;
  reject(error: unknown): void;
}

const pending: PendingDownload[] = [];
let busy = false;

/** Keep the worker slot occupied until the browser has actually been offered the JPEG. */
export function browserDownload(name: string, bytes: ArrayBuffer, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    pending.push({ name, blob: new Blob([bytes], { type: 'image/jpeg' }), signal, resolve, reject });
    if (!busy) offerNext();
  });
}

function offerNext(): void {
  let next = pending.shift();
  while (next?.signal?.aborted) {
    next.reject(next.signal.reason);
    next = pending.shift();
  }
  busy = !!next;
  if (!next) return;
  try {
    clickDownload(next.name, next.blob);
    next.resolve();
  } catch (error) {
    next.reject(error);
  }
  // Keep the gap even if the queue is temporarily empty.
  setTimeout(offerNext, DOWNLOAD_INTERVAL_MS);
}

function clickDownload(name: string, blob: Blob): void {
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  try {
    document.body.append(a);
    a.click();
  } finally {
    a.remove();
    // Earlier revocation can cancel a download, even during a long burst.
    setTimeout(() => URL.revokeObjectURL(url), URL_LIFETIME_MS);
  }
}

/** Group files of `<input webkitdirectory>` by their relative path. */
export function fromFileList(files: Iterable<File>): { rootName: string; files: RelativeFile[] } {
  const out: RelativeFile[] = [];
  let rootName = '';
  for (const file of files) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const parts = rel.split('/').filter((p) => p.length > 0);
    if (parts.length > 1) {
      rootName ||= parts[0] as string;
      out.push({ segments: parts.slice(1), file });
    } else {
      out.push({ segments: [file.name], file });
    }
  }
  return { rootName: rootName || 'Selected files', files: out };
}

export class FallbackAdapter implements DirectoryAdapter {
  readonly kind = 'fallback' as const;
  readonly writesInPlace = false;
  private readonly byDir = new Map<string, Map<string, File>>();
  private readonly subdirs = new Map<string, Set<string>>();

  constructor(
    readonly displayName: string,
    files: readonly RelativeFile[],
    private readonly download: Downloader = browserDownload,
  ) {
    for (const f of files) {
      const dir = f.segments.slice(0, -1);
      const name = f.segments[f.segments.length - 1];
      if (!name || dir.some((s) => s.startsWith('.'))) continue;
      const k = dir.join('/');
      let m = this.byDir.get(k);
      if (!m) {
        m = new Map();
        this.byDir.set(k, m);
      }
      m.set(name, f.file);
      for (let i = 0; i < dir.length; i++) {
        const parent = dir.slice(0, i).join('/');
        let s = this.subdirs.get(parent);
        if (!s) {
          s = new Set();
          this.subdirs.set(parent, s);
        }
        s.add(dir[i] as string);
      }
    }
    if (!this.byDir.has('')) this.byDir.set('', new Map());
  }

  async enumerate(recursive: boolean): Promise<DirListing[]> {
    const keys = [...this.byDir.keys()].filter((k) => recursive || k === '').sort();
    return keys.map((k) => {
      const m = this.byDir.get(k) as Map<string, File>;
      const sizes = new Map<string, number>();
      for (const [n, f] of m) sizes.set(n, f.size);
      return {
        path: k === '' ? [] : k.split('/'),
        names: [...m.keys()],
        dirs: [...(this.subdirs.get(k) ?? [])],
        sizes,
      };
    });
  }

  async getFile(dir: DirPath, name: string): Promise<File> {
    const f = this.byDir.get(dir.join('/'))?.get(name);
    if (!f) throw new DOMException(`${name} not found`, 'NotFoundError');
    return f;
  }

  /** Only the selected folder's snapshot is known; downloads land elsewhere. */
  async exists(dir: DirPath, name: string): Promise<boolean> {
    return this.byDir.get(dir.join('/'))?.has(name) ?? false;
  }

  async writeOutput(_dir: DirPath, name: string, bytes: ArrayBuffer, options: WriteOptions): Promise<void> {
    options.signal?.throwIfAborted();
    await this.download(options.downloadName ?? name, bytes, options.signal);
  }

  async removeStalePartials(): Promise<CleanupResult> {
    // Nothing is ever written into the folder.
    return { removed: 0, failed: [] };
  }

  async removeOwnPartials(): Promise<CleanupResult> {
    return { removed: 0, failed: [] };
  }

  async requestAccess(): Promise<boolean> {
    return true;
  }
}
