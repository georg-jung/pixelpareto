import { describe, expect, it } from 'vitest';
import { FsaAdapter } from '../../src/fs/fsa';
import { classifyFsError, FsError } from '../../src/fs/types';
import { MemDir } from '../support/memfs';

const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

describe('FsaAdapter', () => {
  it('enumerates a snapshot, skips hidden directories, recurses only when asked', async () => {
    const root = new MemDir('Shoot');
    root.put('a.tif', 'AAAA');
    root.put('b.jpg', 'x');
    root.put('sub/c.tif', 'CC');
    root.put('.hidden/d.tif', 'D');
    const fs = new FsaAdapter(root);
    const flat = await fs.enumerate(false);
    expect(flat).toHaveLength(1);
    expect(flat[0]?.names.sort()).toEqual(['a.tif', 'b.jpg']);
    expect(flat[0]?.sizes.get('a.tif')).toBe(4);
    expect(flat[0]?.sizes.has('b.jpg')).toBe(false);
    const deep = await fs.enumerate(true);
    expect(deep.map((d) => d.path.join('/'))).toEqual(['', 'sub']);
    expect((await fs.getFile(['sub'], 'c.tif')).size).toBe(2);
  });

  it('writes via a partial file and renames it', async () => {
    const root = new MemDir('r');
    const fs = new FsaAdapter(root);
    await fs.writeOutput([], 'a.jpg', bytes('jpeg'), { replace: false });
    expect(root.list()).toEqual(['a.jpg']);
    expect(root.read('a.jpg')).toBe('jpeg');
    expect(root.log).toEqual(['create .a.jpg.pixelpareto-partial']);
  });

  it('writes directly when move() is unavailable', async () => {
    const root = new MemDir('r', {}, false);
    const fs = new FsaAdapter(root);
    await fs.writeOutput([], 'a.jpg', bytes('jpeg'), { replace: false });
    expect(root.list()).toEqual(['a.jpg']);
    expect(root.read('a.jpg')).toBe('jpeg');
  });

  it('never overwrites a file that appeared after the scan', async () => {
    const root = new MemDir('r');
    root.put('a.jpg', 'theirs');
    const fs = new FsaAdapter(root);
    await expect(fs.writeOutput([], 'a.jpg', bytes('ours'), { replace: false })).rejects.toMatchObject({
      kind: 'exists',
    });
    expect(root.read('a.jpg')).toBe('theirs');
    expect(root.list()).toEqual(['a.jpg']);
  });

  it('replaces when the plan says so', async () => {
    const root = new MemDir('r');
    root.put('a.JPG', 'old');
    const fs = new FsaAdapter(root);
    await fs.writeOutput([], 'a.JPG', bytes('new'), { replace: true });
    expect(root.read('a.JPG')).toBe('new');
  });

  it('removes the partial file and classifies errors when writing fails', async () => {
    for (const [name, kind] of [
      ['QuotaExceededError', 'disk-full'],
      ['NotAllowedError', 'permission'],
      ['InvalidStateError', 'other'],
    ] as const) {
      for (const hasMove of [true, false]) {
        const root = new MemDir('r', { writeError: name }, hasMove);
        root.put('keep.txt', 'k');
        const fs = new FsaAdapter(root);
        const err = await fs.writeOutput([], 'a.jpg', bytes('x'), { replace: false }).catch((e) => e);
        expect(err).toBeInstanceOf(FsError);
        expect(err.kind).toBe(kind);
        expect(root.list()).toEqual(['keep.txt']);
      }
    }
  });

  it('a failed replace keeps the original file', async () => {
    const root = new MemDir('r');
    root.put('a.jpg', 'original');
    root.faults.writeError = 'QuotaExceededError';
    const fs = new FsaAdapter(root);
    await expect(fs.writeOutput([], 'a.jpg', bytes('x'), { replace: true })).rejects.toMatchObject({
      kind: 'disk-full',
    });
    expect(root.read('a.jpg')).toBe('original');
  });

  it('aborts before committing when the signal fires', async () => {
    const root = new MemDir('r');
    const fs = new FsaAdapter(root);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(fs.writeOutput([], 'a.jpg', bytes('x'), { replace: false, signal: ctrl.signal })).rejects.toThrow();
    expect(root.list()).toEqual([]);
  });

  it('removes only stale partial files', async () => {
    const root = new MemDir('r');
    root.put('.a.jpg.pixelpareto-partial', 'p');
    root.put('.other', 'o');
    root.put('a.jpg.pixelpareto-partial', 'not hidden: not ours');
    root.put('sub/.b.jpg.pixelpareto-partial', 'p');
    const fs = new FsaAdapter(root);
    await fs.enumerate(true);
    expect(await fs.removePartials([[], ['sub']])).toBe(2);
    expect(root.list()).toEqual(['.other', 'a.jpg.pixelpareto-partial']);
  });

  it('reports a vanished input as NotFoundError', async () => {
    const root = new MemDir('r');
    const fs = new FsaAdapter(root);
    const err = await fs.getFile([], 'gone.tif').catch((e) => e);
    expect(classifyFsError(err).kind).toBe('not-found');
  });

  it('asks for permission through the handle', async () => {
    const root = new MemDir('r', { permission: 'denied' });
    expect(await new FsaAdapter(root).requestAccess()).toBe(false);
    root.faults.permission = 'granted';
    expect(await new FsaAdapter(root).requestAccess()).toBe(true);
  });
});

describe('classifyFsError', () => {
  it('maps DOMException names', () => {
    expect(classifyFsError(new DOMException('x', 'SecurityError')).kind).toBe('permission');
    expect(classifyFsError(new DOMException('x', 'NotFoundError')).kind).toBe('not-found');
    expect(classifyFsError(new Error('No space left on device')).kind).toBe('disk-full');
    expect(classifyFsError(new Error('boom')).kind).toBe('other');
  });
});
