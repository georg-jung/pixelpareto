/**
 * In-memory implementation of the FileSystemDirectoryHandle subset used by
 * src/fs/fsa.ts, faithful to the File System Standard where it matters for
 * file safety:
 *
 * - getFileHandle({create:true}) returns an existing file instead of failing,
 *   and creating a new one immediately reserves the name with an empty file;
 * - createWritable() writes to a swap buffer that close() commits atomically;
 * - move() replaces an existing destination (as Chromium does in OPFS).
 *
 * Every step can fail with a chosen DOMException name, and a `before` hook
 * runs (and may await) before each step, to interleave a concurrent writer
 * or a cancellation at an exact point.
 */

import type { DirHandleLike, FileHandleLike, WritableLike } from '../../src/fs/fsa';

export type Step =
  'getFileHandle' | 'create' | 'createWritable' | 'write' | 'close' | 'move' | 'remove' | 'getFile' | 'values';

export interface FaultPlan {
  /** Steps that throw a DOMException with this name (until cleared). */
  fail?: Partial<Record<Step, string>>;
  permission?: PermissionState;
  /** Runs before each step; `name` is the entry name involved. */
  before?: (step: Step, name: string) => void | Promise<void>;
  /** The handles have no move() (older browsers). */
  noMove?: boolean;
  /** Clock for lastModified. */
  now?: () => number;
}

type Node = MemDir | MemFile;

function domErr(name: string, msg = name): DOMException {
  return new DOMException(msg, name);
}

async function step(faults: FaultPlan, s: Step, name: string): Promise<void> {
  await faults.before?.(s, name);
  if (faults.permission === 'denied' && s !== 'getFile') throw domErr('NotAllowedError');
  const f = faults.fail?.[s];
  if (f) throw domErr(f);
}

export class MemFile implements FileHandleLike {
  readonly kind = 'file' as const;
  data: Uint8Array = new Uint8Array();
  mtime: number;
  /** Number of writables committed to this file. */
  commits = 0;
  move?: (newName: string) => Promise<void>;

  constructor(
    public name: string,
    public parent: MemDir,
  ) {
    this.mtime = parent.faults.now?.() ?? Date.now();
    if (!parent.faults.noMove) {
      this.move = async (newName: string) => {
        await step(this.parent.faults, 'move', newName);
        if (this.parent.entries.get(this.name) !== this) throw domErr('NotFoundError');
        const existing = this.parent.entries.get(newName);
        if (existing instanceof MemDir) throw domErr('InvalidModificationError');
        this.parent.entries.delete(this.name);
        this.name = newName;
        this.parent.entries.set(newName, this); // replaces an existing file
        this.parent.log.push(`move ${newName}`);
      };
    }
  }

  async getFile(): Promise<File> {
    await step(this.parent.faults, 'getFile', this.name);
    if (this.parent.entries.get(this.name) !== this) throw domErr('NotFoundError');
    return new File([this.data.slice()], this.name, { lastModified: this.mtime });
  }

  async createWritable(options?: { keepExistingData?: boolean }): Promise<WritableLike> {
    const faults = this.parent.faults;
    await step(faults, 'createWritable', this.name);
    let buf = options?.keepExistingData ? this.data.slice() : new Uint8Array();
    let closed = false;
    return {
      write: async (d) => {
        await step(faults, 'write', this.name);
        if (closed) throw domErr('InvalidStateError');
        const bytes =
          d instanceof Blob ? new Uint8Array(await d.arrayBuffer()) : d instanceof Uint8Array ? d : new Uint8Array(d);
        const next = new Uint8Array(buf.length + bytes.length);
        next.set(buf);
        next.set(bytes, buf.length);
        buf = next;
      },
      close: async () => {
        await step(faults, 'close', this.name);
        if (closed) throw domErr('InvalidStateError');
        closed = true;
        if (this.parent.entries.get(this.name) !== this) throw domErr('NotFoundError');
        // Atomic commit like Chromium's swap file.
        this.data = buf;
        this.mtime = faults.now?.() ?? Date.now();
        this.commits += 1;
      },
      abort: async () => {
        closed = true;
      },
    };
  }
}

export class MemDir implements DirHandleLike {
  readonly kind = 'directory' as const;
  readonly entries = new Map<string, Node>();
  log: string[] = [];

  constructor(
    public name: string,
    public faults: FaultPlan = {},
  ) {}

  async queryPermission(): Promise<PermissionState> {
    return this.faults.permission ?? 'granted';
  }

  async requestPermission(): Promise<PermissionState> {
    return this.faults.permission ?? 'granted';
  }

  async *values(): AsyncIterable<FileHandleLike | DirHandleLike> {
    await step(this.faults, 'values', this.name);
    for (const v of [...this.entries.values()]) yield v;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
    await step(this.faults, 'getFileHandle', name);
    const e = this.entries.get(name);
    if (e instanceof MemFile) return e;
    if (e) throw domErr('TypeMismatchError');
    if (!options?.create) throw domErr('NotFoundError');
    await step(this.faults, 'create', name);
    // A concurrent creator may have won while we awaited.
    const again = this.entries.get(name);
    if (again instanceof MemFile) return again;
    this.log.push(`create ${name}`);
    const f = new MemFile(name, this);
    this.entries.set(name, f);
    return f;
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike> {
    const e = this.entries.get(name);
    if (e instanceof MemDir) return e;
    if (e) throw domErr('TypeMismatchError');
    if (!options?.create) throw domErr('NotFoundError');
    const d = new MemDir(name, this.faults);
    this.entries.set(name, d);
    return d;
  }

  async removeEntry(name: string): Promise<void> {
    await step(this.faults, 'remove', name);
    if (!this.entries.has(name)) throw domErr('NotFoundError');
    this.log.push(`remove ${name}`);
    this.entries.delete(name);
  }

  // ---- test helpers (synchronous, no faults)

  private resolve(path: string, create: boolean): { dir: MemDir; name: string } {
    const parts = path.split('/');
    const name = parts.pop() as string;
    let d: MemDir = this;
    for (const p of parts) {
      let next = d.entries.get(p);
      if (!next) {
        if (!create) throw new Error(`no such dir ${p}`);
        next = new MemDir(p, this.faults);
        d.entries.set(p, next);
      }
      d = next as MemDir;
    }
    return { dir: d, name };
  }

  put(path: string, content: string | Uint8Array, mtime?: number): MemFile {
    const { dir, name } = this.resolve(path, true);
    const f = new MemFile(name, dir);
    f.data = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    if (mtime !== undefined) f.mtime = mtime;
    dir.entries.set(name, f);
    return f;
  }

  mkdir(path: string): void {
    const { dir, name } = this.resolve(path, true);
    if (!dir.entries.has(name)) dir.entries.set(name, new MemDir(name, this.faults));
  }

  /** All file paths, sorted. */
  list(prefix = ''): string[] {
    const out: string[] = [];
    for (const [n, e] of this.entries) {
      if (e instanceof MemDir) out.push(...e.list(`${prefix}${n}/`));
      else out.push(prefix + n);
    }
    return out.sort();
  }

  read(path: string): string {
    const { dir, name } = this.resolve(path, false);
    return new TextDecoder().decode((dir.entries.get(name) as MemFile).data);
  }

  file(path: string): MemFile {
    const { dir, name } = this.resolve(path, false);
    return dir.entries.get(name) as MemFile;
  }
}
