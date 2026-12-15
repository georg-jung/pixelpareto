/**
 * Turning a drop into a directory adapter.
 *
 * Chromium: `DataTransferItem.getAsFileSystemHandle()` gives a writable
 * directory handle. Elsewhere: `webkitGetAsEntry()` walks the dropped folder
 * read-only (fallback mode).
 */

import { FallbackAdapter, type RelativeFile } from './fallback';
import type { DirHandleLike } from './fsa';

type ItemWithHandle = DataTransferItem & {
  getAsFileSystemHandle?: () => Promise<{ kind: string; name: string } | null>;
};

export type DropResult =
  | { kind: 'directory'; handle: DirHandleLike }
  | { kind: 'files'; rootName: string; files: RelativeFile[] }
  | { kind: 'none'; reason: string };

/**
 * Must be called synchronously inside the `drop` handler: the DataTransfer
 * items are only accessible during the event, so all handle/entry requests
 * are started before the first await.
 */
export function readDrop(dt: DataTransfer, preferHandles: boolean): Promise<DropResult> {
  const items = [...dt.items].filter((i) => i.kind === 'file');
  if (items.length === 0) return Promise.resolve({ kind: 'none', reason: 'Nothing to open was dropped.' });

  // Capture everything during the event: items are inaccessible afterwards.
  const entries = items.map((i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => e !== null);
  if (preferHandles && typeof (items[0] as ItemWithHandle).getAsFileSystemHandle === 'function') {
    const pending = items.map((i) => (i as ItemWithHandle).getAsFileSystemHandle?.() ?? Promise.resolve(null));
    return Promise.all(pending).then(
      (handles): DropResult | Promise<DropResult> => {
        const dirs = handles.filter((h) => h?.kind === 'directory');
        if (dirs.length === 1) return { kind: 'directory', handle: dirs[0] as unknown as DirHandleLike };
        if (dirs.length > 1) return { kind: 'none', reason: 'Drop one folder at a time.' };
        return {
          kind: 'none',
          reason:
            'Drop a folder, not individual files: PixelPareto writes the JPEGs into the folder next to the originals.',
        };
      },
      // The handle API failed: fall back to reading the entries (download mode).
      () => collectEntries(entries),
    );
  }
  return collectEntries(entries);
}

async function readAllEntries(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = dir.createReader();
  const out: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) return out;
    out.push(...batch);
  }
}

function entryFile(e: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => e.file(resolve, reject));
}

async function collectEntries(entries: FileSystemEntry[]): Promise<DropResult> {
  const dirs = entries.filter((e): e is FileSystemDirectoryEntry => e.isDirectory);
  const files: RelativeFile[] = [];
  if (dirs.length === 1 && entries.length === 1) {
    const root = dirs[0] as FileSystemDirectoryEntry;
    const walk = async (d: FileSystemDirectoryEntry, prefix: string[]): Promise<void> => {
      for (const e of await readAllEntries(d)) {
        if (e.isFile) {
          files.push({ segments: [...prefix, e.name], file: await entryFile(e as FileSystemFileEntry) });
        } else if (e.isDirectory && !e.name.startsWith('.')) {
          await walk(e as FileSystemDirectoryEntry, [...prefix, e.name]);
        }
      }
    };
    await walk(root, []);
    return { kind: 'files', rootName: root.name, files };
  }
  for (const e of entries) {
    if (e.isFile) files.push({ segments: [e.name], file: await entryFile(e as FileSystemFileEntry) });
  }
  if (files.length === 0) return { kind: 'none', reason: 'Drop one folder at a time.' };
  return { kind: 'files', rootName: 'Dropped files', files };
}

export function fallbackFromDrop(r: Extract<DropResult, { kind: 'files' }>): FallbackAdapter {
  return new FallbackAdapter(r.rootName, r.files);
}
