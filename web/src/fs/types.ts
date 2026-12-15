/**
 * Directory adapter: the only way the batch touches the user's files.
 *
 * Two implementations: the File System Access API (reads and writes in place)
 * and a read-only fallback whose outputs become downloads.
 */

/** A directory relative to the chosen root; `[]` is the root itself. */
export type DirPath = readonly string[];

export interface DirListing {
  path: DirPath;
  /** All file names in this directory at scan time. */
  names: string[];
  /** All subdirectory names (they occupy output names). */
  dirs: string[];
  /** Sizes of inputs and of existing JPEGs, by name (missing when unreadable). */
  sizes: Map<string, number>;
}

export interface WriteOptions {
  /** The planned action is `replace`: overwriting the existing file is intended. */
  replace: boolean;
  /**
   * Replacing an empty leftover: only proceed while the existing file is
   * still 0 bytes, otherwise treat it as a file that appeared.
   */
  expectEmpty?: boolean;
  /** Abort before the output is committed. Once publication started, the write completes. */
  signal?: AbortSignal;
  /** Download mode: the suggested file name. */
  downloadName?: string;
}

export interface CleanupResult {
  removed: number;
  /** Human-readable problems (names of files that could not be removed). */
  failed: string[];
}

export interface DirectoryAdapter {
  readonly kind: 'fsa' | 'fallback';
  /** Name of the chosen folder, for display only. */
  readonly displayName: string;
  /** Outputs land next to the originals (false: downloads). */
  readonly writesInPlace: boolean;

  /** Snapshot of all directories (only the root unless recursive). Hidden directories are skipped. */
  enumerate(recursive: boolean): Promise<DirListing[]>;
  /** The input file. Throws a `NotFoundError` DOMException when it vanished. */
  getFile(dir: DirPath, name: string): Promise<File>;
  /** Does an entry (file or directory) of this name exist now? */
  exists(dir: DirPath, name: string): Promise<boolean>;
  /** Write an output so that a partial file never has the final name. */
  writeOutput(dir: DirPath, name: string, bytes: ArrayBuffer, options: WriteOptions): Promise<void>;
  /**
   * Remove leftover partial files of *other* writers that are older than
   * STALE_PARTIAL_MS (an interrupted earlier run). Fresh ones may belong to
   * a run in progress and are kept. Never touches anything else.
   */
  removeStalePartials(dirs: readonly DirPath[], now?: number): Promise<CleanupResult>;
  /** Remove partial files this adapter created and has not published. */
  removeOwnPartials(): Promise<CleanupResult>;
  /** Ask the browser again for read/write access (must run in a user gesture). */
  requestAccess(): Promise<boolean>;
}

/** Partials of other writers younger than this are left alone (same rule as the CLI). */
export const STALE_PARTIAL_MS = 15 * 60 * 1000;

/** Why a write could not complete, as the batch needs to react. */
export type FsErrorKind = 'permission' | 'disk-full' | 'not-found' | 'exists' | 'other';

export class FsError extends Error {
  constructor(
    readonly kind: FsErrorKind,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'FsError';
  }
}

export class TargetExistsError extends FsError {
  constructor(name: string) {
    super('exists', `"${name}" appeared after the folder was scanned; it was left untouched.`);
  }
}

export function isAbort(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === 'AbortError';
}

/** Map browser errors to what the batch should do about them. */
export function classifyFsError(e: unknown): FsError {
  if (e instanceof FsError) return e;
  const name = (e as { name?: unknown } | null)?.name;
  const message = String((e as { message?: unknown } | null)?.message ?? e);
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return new FsError('permission', 'The browser no longer allows access to the folder.', e);
    case 'QuotaExceededError':
      return new FsError('disk-full', 'The disk is full (or the browser storage quota was reached).', e);
    case 'NotFoundError':
      return new FsError('not-found', 'The file or folder no longer exists.', e);
    case 'NotReadableError':
      return new FsError(
        'other',
        'The file could not be read. It may have been changed or locked by another program.',
        e,
      );
    default:
      if (/no space|disk full|not enough space/i.test(message)) {
        return new FsError('disk-full', 'The disk is full.', e);
      }
      return new FsError('other', message || 'The file could not be written.', e);
  }
}
