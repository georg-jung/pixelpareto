/**
 * Fallback for browsers without `showDirectoryPicker` (Firefox, Safari):
 * inputs come from `<input type=file webkitdirectory>` or a drop, and each
 * JPEG is offered as a download as soon as it is ready. Never zipped: a
 * batch can be many gigabytes.
 */

import type { DirectoryAdapter, DirListing, DirPath, WriteOptions } from './types';

export interface RelativeFile {
  /** Path segments below the chosen folder, the last one being the file name. */
  segments: string[];
  file: File;
}

export type Downloader = (name: string, bytes: ArrayBuffer) => void;

export function browserDownload(name: string, bytes: ArrayBuffer): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  // Revoking immediately can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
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
  private readonly written = new Set<string>();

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
    }
    if (!this.byDir.has('')) this.byDir.set('', new Map());
  }

  async enumerate(recursive: boolean): Promise<DirListing[]> {
    const keys = [...this.byDir.keys()].filter((k) => recursive || k === '').sort();
    return keys.map((k) => {
      const m = this.byDir.get(k) as Map<string, File>;
      const sizes = new Map<string, number>();
      for (const [n, f] of m) sizes.set(n, f.size);
      return { path: k === '' ? [] : k.split('/'), names: [...m.keys()], sizes };
    });
  }

  async getFile(dir: DirPath, name: string): Promise<File> {
    const f = this.byDir.get(dir.join('/'))?.get(name);
    if (!f) throw new DOMException(`${name} not found`, 'NotFoundError');
    return f;
  }

  async exists(dir: DirPath, name: string): Promise<boolean> {
    const k = `${dir.join('/')}/${name}`;
    return this.written.has(k) || (this.byDir.get(dir.join('/'))?.has(name) ?? false);
  }

  async writeOutput(dir: DirPath, name: string, bytes: ArrayBuffer, options: WriteOptions): Promise<void> {
    options.signal?.throwIfAborted();
    this.download(name, bytes);
    this.written.add(`${dir.join('/')}/${name}`);
  }

  async removePartials(_dirs: readonly DirPath[]): Promise<number> {
    // Nothing is ever written into the folder.
    return 0;
  }

  async requestAccess(): Promise<boolean> {
    return true;
  }
}
