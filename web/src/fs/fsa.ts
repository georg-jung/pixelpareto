/**
 * Directory adapter on the File System Access API: reads inputs and writes
 * JPEGs next to them.
 *
 * Only a structural subset of the handle interfaces is used, so tests can
 * run against an in-memory fake and the TypeScript DOM lib (which lacks the
 * permission and move APIs) is not needed.
 */

import { isInput, isPartial, partialName } from '../batch/naming';
import {
  classifyFsError,
  type DirectoryAdapter,
  type DirListing,
  type DirPath,
  FsError,
  TargetExistsError,
  type WriteOptions,
} from './types';

export interface WritableLike {
  write(data: ArrayBuffer | Uint8Array | Blob): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface PermissionDescriptorLike {
  mode: 'read' | 'readwrite';
}

export interface HandleLike {
  readonly kind: 'file' | 'directory';
  readonly name: string;
  queryPermission?(d: PermissionDescriptorLike): Promise<PermissionState>;
  requestPermission?(d: PermissionDescriptorLike): Promise<PermissionState>;
}

export interface FileHandleLike extends HandleLike {
  readonly kind: 'file';
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<WritableLike>;
  move?(newName: string): Promise<void>;
}

export interface DirHandleLike extends HandleLike {
  readonly kind: 'directory';
  values(): AsyncIterable<FileHandleLike | DirHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

/** Read/write permission state for a handle; `granted` when the API is absent (OPFS, tests). */
export async function queryReadWrite(handle: HandleLike): Promise<PermissionState> {
  if (!handle.queryPermission) return 'granted';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

/** Must be called from a user gesture when the state is `prompt`. */
export async function requestReadWrite(handle: HandleLike): Promise<boolean> {
  if ((await queryReadWrite(handle)) === 'granted') return true;
  if (!handle.requestPermission) return false;
  try {
    return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

function isNotFound(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === 'NotFoundError';
}

function isTypeMismatch(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === 'TypeMismatchError';
}

export interface FsaAdapterOptions {
  /** Use `FileSystemHandle.move()` for the final rename when available. */
  useMove?: boolean;
}

export class FsaAdapter implements DirectoryAdapter {
  readonly kind = 'fsa' as const;
  readonly writesInPlace = true;
  readonly displayName: string;
  /** Set once `move()` turned out not to work here; later writes go direct. */
  private moveBroken: boolean;
  private readonly dirCache = new Map<string, Promise<DirHandleLike>>();

  constructor(
    readonly root: DirHandleLike,
    options: FsaAdapterOptions = {},
  ) {
    this.displayName = root.name;
    this.moveBroken = options.useMove === false;
  }

  private dir(path: DirPath): Promise<DirHandleLike> {
    if (path.length === 0) return Promise.resolve(this.root);
    const k = path.join('/');
    let p = this.dirCache.get(k);
    if (!p) {
      const parentPath = path.slice(0, -1);
      const last = path[path.length - 1] as string;
      p = this.dir(parentPath).then((parent) => parent.getDirectoryHandle(last));
      p.catch(() => this.dirCache.delete(k));
      this.dirCache.set(k, p);
    }
    return p;
  }

  async enumerate(recursive: boolean): Promise<DirListing[]> {
    const out: DirListing[] = [];
    const visit = async (handle: DirHandleLike, path: string[]): Promise<void> => {
      const names: string[] = [];
      const sizes = new Map<string, number>();
      const subdirs: DirHandleLike[] = [];
      const files: FileHandleLike[] = [];
      for await (const entry of handle.values()) {
        if (entry.kind === 'file') {
          names.push(entry.name);
          files.push(entry);
        } else if (recursive && !entry.name.startsWith('.')) {
          subdirs.push(entry);
        }
      }
      await Promise.all(
        files
          .filter((f) => isInput(f.name))
          .map(async (f) => {
            try {
              sizes.set(f.name, (await f.getFile()).size);
            } catch {
              // Unreadable now; it will fail with a clear error when converted.
            }
          }),
      );
      out.push({ path, names, sizes });
      subdirs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const d of subdirs) {
        const p = [...path, d.name];
        this.dirCache.set(p.join('/'), Promise.resolve(d));
        await visit(d, p);
      }
    };
    await visit(this.root, []);
    return out;
  }

  async getFile(dir: DirPath, name: string): Promise<File> {
    const d = await this.dir(dir);
    const fh = await d.getFileHandle(name);
    return fh.getFile();
  }

  async exists(dir: DirPath, name: string): Promise<boolean> {
    const d = await this.dir(dir);
    try {
      await d.getFileHandle(name);
      return true;
    } catch (e) {
      if (isNotFound(e)) return false;
      if (isTypeMismatch(e)) return true; // A directory of that name.
      throw e;
    }
  }

  async writeOutput(dir: DirPath, name: string, bytes: ArrayBuffer, options: WriteOptions): Promise<void> {
    let d: DirHandleLike;
    try {
      d = await this.dir(dir);
    } catch (e) {
      throw classifyFsError(e);
    }
    // Snapshot semantics hold for inputs, but a JPEG may have appeared since
    // the scan (another tab, another program). Never overwrite it.
    if (!options.replace && (await this.existsIn(d, name))) {
      throw new TargetExistsError(name);
    }
    if (!options.replace && !this.moveBroken) {
      const moved = await this.writeViaPartial(d, name, bytes, options.signal);
      if (moved) return;
    }
    await this.writeDirect(d, name, bytes, options);
  }

  /**
   * Write `.<name>.pixelpareto-partial`, then rename it. Returns false when
   * `move()` is unsupported here (the partial is removed; caller writes direct).
   */
  private async writeViaPartial(
    d: DirHandleLike,
    name: string,
    bytes: ArrayBuffer,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const tmp = partialName(name);
    let fh: FileHandleLike;
    try {
      fh = await d.getFileHandle(tmp, { create: true });
    } catch (e) {
      throw classifyFsError(e);
    }
    if (typeof fh.move !== 'function') {
      await d.removeEntry(tmp).catch(() => undefined);
      this.moveBroken = true;
      return false;
    }
    try {
      const w = await fh.createWritable();
      try {
        await w.write(bytes);
        signal?.throwIfAborted();
        await w.close();
      } catch (e) {
        await w.abort().catch(() => undefined);
        throw e;
      }
      signal?.throwIfAborted();
      // Re-check right before committing: move() may replace an existing file.
      if (await this.existsIn(d, name)) throw new TargetExistsError(name);
      try {
        await fh.move(name);
      } catch (e) {
        const n = (e as { name?: string } | null)?.name;
        if (n === 'NotSupportedError' || n === 'InvalidModificationError' || n === 'TypeError') {
          this.moveBroken = true;
          await d.removeEntry(tmp).catch(() => undefined);
          return false;
        }
        throw e;
      }
      return true;
    } catch (e) {
      await d.removeEntry(tmp).catch(() => undefined);
      if (e instanceof FsError) throw e;
      if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
      throw classifyFsError(e);
    }
  }

  private async existsIn(d: DirHandleLike, name: string): Promise<boolean> {
    try {
      await d.getFileHandle(name);
      return true;
    } catch (e) {
      if (isNotFound(e)) return false;
      if (isTypeMismatch(e)) return true;
      throw classifyFsError(e);
    }
  }

  /**
   * Write the final name directly. Chromium writes to a swap file and commits
   * atomically on close(); on failure we remove the file only if we created it.
   */
  private async writeDirect(d: DirHandleLike, name: string, bytes: ArrayBuffer, options: WriteOptions): Promise<void> {
    const existed = await this.existsIn(d, name);
    if (existed && !options.replace) throw new TargetExistsError(name);
    let created = false;
    try {
      const fh = await d.getFileHandle(name, { create: true });
      created = !existed;
      const w = await fh.createWritable({ keepExistingData: false });
      try {
        await w.write(bytes);
        options.signal?.throwIfAborted();
        await w.close();
      } catch (e) {
        await w.abort().catch(() => undefined);
        throw e;
      }
    } catch (e) {
      if (created) await d.removeEntry(name).catch(() => undefined);
      if (e instanceof FsError) throw e;
      if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
      throw classifyFsError(e);
    }
  }

  async removePartials(dirs: readonly DirPath[]): Promise<number> {
    let removed = 0;
    for (const path of dirs) {
      let d: DirHandleLike;
      try {
        d = await this.dir(path);
      } catch {
        continue;
      }
      const stale: string[] = [];
      try {
        for await (const entry of d.values()) {
          if (entry.kind === 'file' && isPartial(entry.name)) stale.push(entry.name);
        }
      } catch (e) {
        throw classifyFsError(e);
      }
      for (const n of stale) {
        try {
          await d.removeEntry(n);
          removed += 1;
        } catch (e) {
          if (!isNotFound(e)) throw classifyFsError(e);
        }
      }
    }
    return removed;
  }

  requestAccess(): Promise<boolean> {
    return requestReadWrite(this.root);
  }
}
