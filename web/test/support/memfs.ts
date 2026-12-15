/**
 * In-memory implementation of the FileSystemDirectoryHandle subset used by
 * src/fs/fsa.ts, with switches to simulate missing `move()`, revoked
 * permissions, a full disk and failing writes.
 */

import type { DirHandleLike, FileHandleLike, WritableLike } from '../../src/fs/fsa';

export interface FaultPlan {
  /** Throw this DOMException name from the next write() calls. */
  writeError?: string | null;
  /** Throw this DOMException name from the next getFileHandle() calls. */
  openError?: string | null;
  permission?: PermissionState;
}

type Node = MemDir | MemFile;

function domErr(name: string, msg = name): DOMException {
  return new DOMException(msg, name);
}

export class MemFile implements FileHandleLike {
  readonly kind = 'file' as const;
  data: Uint8Array = new Uint8Array();
  move?: (newName: string) => Promise<void>;

  constructor(
    public name: string,
    public parent: MemDir,
    hasMove: boolean,
  ) {
    if (hasMove) {
      this.move = async (newName: string) => {
        if (this.parent.faults.permission === 'denied') throw domErr('NotAllowedError');
        this.parent.entries.delete(this.name);
        this.name = newName;
        this.parent.entries.set(newName, this);
      };
    }
  }

  async getFile(): Promise<File> {
    if (!this.parent.entries.has(this.name)) throw domErr('NotFoundError');
    return new File([this.data.slice()], this.name);
  }

  async createWritable(options?: { keepExistingData?: boolean }): Promise<WritableLike> {
    const faults = this.parent.faults;
    if (faults.permission === 'denied') throw domErr('NotAllowedError');
    let buf = options?.keepExistingData ? this.data.slice() : new Uint8Array();
    let closed = false;
    return {
      write: async (d) => {
        if (faults.writeError) throw domErr(faults.writeError);
        const bytes =
          d instanceof Blob ? new Uint8Array(await d.arrayBuffer()) : d instanceof Uint8Array ? d : new Uint8Array(d);
        const next = new Uint8Array(buf.length + bytes.length);
        next.set(buf);
        next.set(bytes, buf.length);
        buf = next;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        // Atomic commit like Chromium's swap file.
        this.data = buf;
        if (!this.parent.entries.has(this.name)) this.parent.entries.set(this.name, this);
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
    public hasMove = true,
  ) {}

  async queryPermission(): Promise<PermissionState> {
    return this.faults.permission ?? 'granted';
  }

  async requestPermission(): Promise<PermissionState> {
    return this.faults.permission ?? 'granted';
  }

  async *values(): AsyncIterable<FileHandleLike | DirHandleLike> {
    if (this.faults.permission === 'denied') throw domErr('NotAllowedError');
    for (const v of [...this.entries.values()]) yield v;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
    if (this.faults.openError) throw domErr(this.faults.openError);
    if (this.faults.permission === 'denied') throw domErr('NotAllowedError');
    const e = this.entries.get(name);
    if (e instanceof MemFile) return e;
    if (e) throw domErr('TypeMismatchError');
    if (!options?.create) throw domErr('NotFoundError');
    this.log.push(`create ${name}`);
    const f = new MemFile(name, this, this.hasMove);
    this.entries.set(name, f);
    return f;
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike> {
    const e = this.entries.get(name);
    if (e instanceof MemDir) return e;
    if (e) throw domErr('TypeMismatchError');
    if (!options?.create) throw domErr('NotFoundError');
    const d = new MemDir(name, this.faults, this.hasMove);
    this.entries.set(name, d);
    return d;
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.entries.has(name)) throw domErr('NotFoundError');
    this.log.push(`remove ${name}`);
    this.entries.delete(name);
  }

  // ---- test helpers

  put(path: string, content: string | Uint8Array): void {
    const parts = path.split('/');
    const name = parts.pop() as string;
    let d: MemDir = this;
    for (const p of parts) {
      let next = d.entries.get(p);
      if (!next) {
        next = new MemDir(p, this.faults, this.hasMove);
        d.entries.set(p, next);
      }
      d = next as MemDir;
    }
    const f = new MemFile(name, d, this.hasMove);
    f.data = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    d.entries.set(name, f);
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
    const parts = path.split('/');
    const name = parts.pop() as string;
    let d: MemDir = this;
    for (const p of parts) d = d.entries.get(p) as MemDir;
    return new TextDecoder().decode((d.entries.get(name) as MemFile).data);
  }
}
