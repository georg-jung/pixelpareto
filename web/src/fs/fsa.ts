/**
 * Directory adapter on the File System Access API: reads inputs and writes
 * JPEGs next to them.
 *
 * Only a structural subset of the handle interfaces is used, so tests can
 * run against an in-memory fake and the TypeScript DOM lib (which lacks the
 * permission and move APIs) is not needed.
 *
 * Publication (see web/README.md, "File safety"):
 * - Each output is written to a per-writer partial file
 *   `.<output>.<token>-<n>.pixelpareto-partial`, then renamed with `move()`
 *   after re-checking that the destination is still free.
 * - Without `move()` (or when it reports NotSupportedError) the final name is
 *   written directly; Chromium commits the bytes atomically on `close()`.
 * - This adapter only ever deletes partials it created, foreign partials
 *   older than 15 minutes, and an empty final-name reservation it created
 *   itself. Nothing else.
 * - The File System Access API has no "create only if absent" rename, so a
 *   file created by another program in the instant between the last check
 *   and `move()`/`getFileHandle()` can still be replaced. Tabs of this app
 *   are serialized with a Web Lock (see BatchController).
 */

import { isInput, isPartial, writerPartialName } from '../batch/naming';
import {
  type CleanupResult,
  classifyFsError,
  type DirectoryAdapter,
  type DirListing,
  type DirPath,
  isAbort,
  STALE_PARTIAL_MS,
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

function errName(e: unknown): string | undefined {
  return (e as { name?: string } | null)?.name;
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T>(items: readonly T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
}

function randomToken(): string {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const PROBE_CONCURRENCY = 8;

type Stat = null | 'dir' | { size: number };

export interface FsaAdapterOptions {
  /** Use `FileSystemHandle.move()` for the final rename when available. */
  useMove?: boolean;
  /** Writer token used in partial names (tests). */
  token?: string;
}

export class FsaAdapter implements DirectoryAdapter {
  readonly kind = 'fsa' as const;
  readonly writesInPlace = true;
  readonly displayName: string;
  readonly token: string;
  /** null = not known yet; false = unsupported here, write directly. */
  private moveSupported: boolean | null;
  private counter = 0;
  private readonly dirCache = new Map<string, Promise<DirHandleLike>>();
  /** Partials we created and have not published or removed, by "dir/name". */
  private readonly own = new Map<string, { dir: DirHandleLike; name: string }>();

  constructor(
    readonly root: DirHandleLike,
    options: FsaAdapterOptions = {},
  ) {
    this.displayName = root.name;
    this.moveSupported = options.useMove === false ? false : null;
    this.token = options.token ?? randomToken();
  }

  /** Partial file names currently owned (tests, diagnostics). */
  get ownedPartials(): string[] {
    return [...this.own.keys()];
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
      const dirs: string[] = [];
      const sizes = new Map<string, number>();
      const subdirs: DirHandleLike[] = [];
      const files: FileHandleLike[] = [];
      for await (const entry of handle.values()) {
        if (entry.kind === 'file') {
          names.push(entry.name);
          files.push(entry);
        } else {
          dirs.push(entry.name);
          if (recursive && !entry.name.startsWith('.')) subdirs.push(entry);
        }
      }
      // Sizes of inputs (progress, ETA) and of existing JPEGs (empty leftovers).
      const probe = files.filter((f) => isInput(f.name) || /\.jpe?g$/i.test(f.name));
      await mapLimit(probe, PROBE_CONCURRENCY, async (f) => {
        try {
          sizes.set(f.name, (await f.getFile()).size);
        } catch {
          // Unreadable now; it will fail with a clear error when converted.
        }
      });
      out.push({ path, names, dirs, sizes });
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

  private async stat(d: DirHandleLike, name: string): Promise<Stat> {
    try {
      const fh = await d.getFileHandle(name);
      return { size: (await fh.getFile()).size };
    } catch (e) {
      if (errName(e) === 'NotFoundError') return null;
      if (errName(e) === 'TypeMismatchError') return 'dir';
      throw classifyFsError(e);
    }
  }

  async exists(dir: DirPath, name: string): Promise<boolean> {
    return (await this.stat(await this.dir(dir), name)) !== null;
  }

  async writeOutput(dir: DirPath, name: string, bytes: ArrayBuffer, options: WriteOptions): Promise<void> {
    const signal = options.signal;
    let d: DirHandleLike;
    try {
      d = await this.dir(dir);
    } catch (e) {
      throw classifyFsError(e);
    }
    signal?.throwIfAborted();
    this.checkTarget(await this.stat(d, name), name, options);
    signal?.throwIfAborted();
    if (!options.replace && this.moveSupported !== false) {
      if (await this.writeViaPartial(d, dir, name, bytes, signal)) return;
    }
    await this.writeDirect(d, name, bytes, options);
  }

  private checkTarget(st: Stat, name: string, options: WriteOptions): void {
    if (st === 'dir') throw new TargetExistsError(name);
    if (st !== null && !options.replace) throw new TargetExistsError(name);
    if (st !== null && options.expectEmpty && st.size !== 0) throw new TargetExistsError(name);
  }

  /**
   * Write the per-writer partial, then rename it. Returns false when `move()`
   * turned out to be unsupported (caller writes directly).
   */
  private async writeViaPartial(
    d: DirHandleLike,
    dir: DirPath,
    name: string,
    bytes: ArrayBuffer,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    this.counter += 1;
    const tmp = writerPartialName(name, this.token, this.counter);
    const ownKey = `${dir.join('/')}/${tmp}`;
    let fh: FileHandleLike;
    try {
      fh = await d.getFileHandle(tmp, { create: true });
    } catch (e) {
      throw classifyFsError(e);
    }
    this.own.set(ownKey, { dir: d, name: tmp });
    if (typeof fh.move !== 'function') {
      this.moveSupported = false;
      await this.removeOwn(ownKey);
      return false;
    }
    try {
      const w = await fh.createWritable();
      try {
        signal?.throwIfAborted();
        await w.write(bytes);
        signal?.throwIfAborted();
        await w.close();
      } catch (e) {
        await w.abort().catch(() => undefined);
        throw e;
      }
      signal?.throwIfAborted();
      // Re-check right before publishing: move() may replace an existing file.
      if ((await this.stat(d, name)) !== null) throw new TargetExistsError(name);
      signal?.throwIfAborted();
      // Publication starts here; from now on a success is a success.
      try {
        await fh.move(name);
      } catch (e) {
        if (errName(e) === 'NotSupportedError') {
          // The operation itself is unavailable here: write directly from now on.
          this.moveSupported = false;
          await this.removeOwn(ownKey);
          return false;
        }
        // Per-file failure (conflict, access, vanished parent): not a capability change.
        if ((await this.stat(d, name).catch(() => null)) !== null) throw new TargetExistsError(name);
        throw e;
      }
      this.own.delete(ownKey);
      this.moveSupported = true;
      return true;
    } catch (e) {
      const problem = await this.removeOwn(ownKey);
      if (isAbort(e)) throw e;
      const err = classifyFsError(e);
      if (problem) err.message += ` ${problem}`;
      throw err;
    }
  }

  /**
   * Write the final name directly. Chromium writes to a swap file and commits
   * on close(); creating the handle reserves the name with an empty file,
   * which we remove on failure only if we created it and it is still empty.
   */
  private async writeDirect(d: DirHandleLike, name: string, bytes: ArrayBuffer, options: WriteOptions): Promise<void> {
    const signal = options.signal;
    const before = await this.stat(d, name);
    this.checkTarget(before, name, options);
    signal?.throwIfAborted();
    let fh: FileHandleLike;
    try {
      fh = await d.getFileHandle(name, { create: true });
    } catch (e) {
      throw classifyFsError(e);
    }
    const created = before === null;
    let w: WritableLike | null = null;
    try {
      w = await fh.createWritable({ keepExistingData: false });
      signal?.throwIfAborted();
      await w.write(bytes);
      signal?.throwIfAborted();
    } catch (e) {
      await w?.abort().catch(() => undefined);
      const problem = created ? await this.releaseReservation(d, name) : null;
      if (isAbort(e)) throw e;
      const err = classifyFsError(e);
      if (problem) err.message += ` ${problem}`;
      throw err;
    }
    // Publication: close() commits; it cannot be undone by cancelling.
    try {
      await w.close();
    } catch (e) {
      const problem = created ? await this.releaseReservation(d, name) : null;
      const err = classifyFsError(e);
      if (problem) err.message += ` ${problem}`;
      throw err;
    }
  }

  /** Remove the empty file our getFileHandle({create}) left, if it is still empty. */
  private async releaseReservation(d: DirHandleLike, name: string): Promise<string | null> {
    try {
      const st = await this.stat(d, name);
      if (st === null) return null;
      if (st === 'dir' || st.size !== 0) return null; // Not ours (anymore): leave it.
      await d.removeEntry(name);
      return null;
    } catch {
      return `The empty file "${name}" could not be removed; delete it before converting again.`;
    }
  }

  private async removeOwn(key: string): Promise<string | null> {
    const entry = this.own.get(key);
    if (!entry) return null;
    try {
      await entry.dir.removeEntry(entry.name);
      this.own.delete(key);
      return null;
    } catch (e) {
      if (errName(e) === 'NotFoundError') {
        this.own.delete(key);
        return null;
      }
      return `The temporary file "${entry.name}" could not be removed.`;
    }
  }

  async removeOwnPartials(): Promise<CleanupResult> {
    const result: CleanupResult = { removed: 0, failed: [] };
    for (const key of [...this.own.keys()]) {
      const name = this.own.get(key)?.name ?? key;
      const problem = await this.removeOwn(key);
      if (problem) result.failed.push(name);
      else result.removed += 1;
    }
    return result;
  }

  async removeStalePartials(dirs: readonly DirPath[], now = Date.now()): Promise<CleanupResult> {
    const result: CleanupResult = { removed: 0, failed: [] };
    const owned = new Set([...this.own.values()].map((v) => v.name));
    for (const path of dirs) {
      let d: DirHandleLike;
      try {
        d = await this.dir(path);
      } catch {
        continue;
      }
      const candidates: FileHandleLike[] = [];
      try {
        for await (const entry of d.values()) {
          if (entry.kind === 'file' && isPartial(entry.name) && !owned.has(entry.name)) candidates.push(entry);
        }
      } catch (e) {
        throw classifyFsError(e);
      }
      for (const f of candidates) {
        try {
          const age = now - (await f.getFile()).lastModified;
          if (!(age > STALE_PARTIAL_MS)) continue; // possibly another run in progress
          await d.removeEntry(f.name);
          result.removed += 1;
        } catch (e) {
          if (errName(e) === 'NotFoundError') continue;
          if (classifyFsError(e).kind === 'permission') throw classifyFsError(e);
          result.failed.push(path.length ? `${path.join('/')}/${f.name}` : f.name);
        }
      }
    }
    return result;
  }

  requestAccess(): Promise<boolean> {
    return requestReadWrite(this.root);
  }
}
