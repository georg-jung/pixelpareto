import { describe, expect, it } from 'vitest';
import { isPartial } from '../../src/batch/naming';
import { FsaAdapter } from '../../src/fs/fsa';
import { classifyFsError, FsError, STALE_PARTIAL_MS } from '../../src/fs/types';
import { MemDir, type Step } from '../support/memfs';

const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const partials = (root: MemDir) => root.list().filter((n) => isPartial(n.split('/').pop() as string));

describe('FsaAdapter: enumeration', () => {
  it('takes a snapshot, records directories, skips hidden directories, recurses only when asked', async () => {
    const root = new MemDir('Shoot');
    root.put('a.tif', 'AAAA');
    root.put('b.jpg', '');
    root.put('notes.txt', 'x');
    root.put('sub/c.tif', 'CC');
    root.put('.hidden/d.tif', 'D');
    root.mkdir('print.jpg');
    const fs = new FsaAdapter(root);
    const flat = await fs.enumerate(false);
    expect(flat).toHaveLength(1);
    expect(flat[0]?.names.sort()).toEqual(['a.tif', 'b.jpg', 'notes.txt']);
    expect(flat[0]?.dirs.sort()).toEqual(['.hidden', 'print.jpg', 'sub']);
    expect(flat[0]?.sizes.get('a.tif')).toBe(4);
    expect(flat[0]?.sizes.get('b.jpg')).toBe(0); // JPEG sizes reveal empty leftovers
    expect(flat[0]?.sizes.has('notes.txt')).toBe(false);
    const deep = await fs.enumerate(true);
    expect(deep.map((d) => d.path.join('/'))).toEqual(['', 'print.jpg', 'sub']);
    expect((await fs.getFile(['sub'], 'c.tif')).size).toBe(2);
  });

  it('bounds concurrent size probes', async () => {
    const root = new MemDir('r');
    for (let i = 0; i < 40; i++) root.put(`f${i}.tif`, 'x');
    let active = 0;
    let max = 0;
    root.faults.before = async (s) => {
      if (s !== 'getFile') return;
      active += 1;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 1));
      active -= 1;
    };
    await new FsaAdapter(root).enumerate(false);
    expect(max).toBeLessThanOrEqual(8);
  });
});

describe('FsaAdapter: publication', () => {
  it('writes a per-writer partial and renames it', async () => {
    const root = new MemDir('r');
    const fs = new FsaAdapter(root, { token: 'tok1' });
    await fs.writeOutput([], 'a.jpg', bytes('jpeg'), { replace: false });
    expect(root.list()).toEqual(['a.jpg']);
    expect(root.read('a.jpg')).toBe('jpeg');
    expect(root.log).toEqual(['create .a.jpg.tok1-1.pixelpareto-partial', 'move a.jpg']);
    expect(fs.ownedPartials).toEqual([]);
  });

  it('two writers for the same name use distinct partials; the second refuses to replace', async () => {
    const root = new MemDir('r');
    const a = new FsaAdapter(root, { token: 'aaaa' });
    const b = new FsaAdapter(root, { token: 'bbbb' });
    let releaseA: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      releaseA = r;
    });
    let paused = false;
    root.faults.before = async (s, name) => {
      if (s === 'move' && !paused && name === 'x.jpg') {
        paused = true;
        await gate; // writer A waits right before publishing
      }
    };
    const first = a.writeOutput([], 'x.jpg', bytes('from A'), { replace: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(partials(root)).toEqual(['.x.jpg.aaaa-1.pixelpareto-partial']);
    root.faults.before = undefined;
    await b.writeOutput([], 'x.jpg', bytes('from B'), { replace: false });
    releaseA();
    // A's final check was already done; this is the documented residual race:
    // a rename can still replace. What must hold: no partial is left, nothing
    // of B's is deleted, and exactly one complete JPEG exists.
    await first.catch(() => undefined);
    expect(partials(root)).toEqual([]);
    expect(['from A', 'from B']).toContain(root.read('x.jpg'));
  });

  it('a destination created by someone else before publication is left untouched', async () => {
    for (const at of ['createWritable', 'write', 'close'] as Step[]) {
      const root = new MemDir('r');
      const fs = new FsaAdapter(root, { token: 't' });
      let done = false;
      root.faults.before = (s) => {
        if (s === at && !done) {
          done = true;
          root.put('a.jpg', 'theirs');
        }
      };
      const err = await fs.writeOutput([], 'a.jpg', bytes('ours'), { replace: false }).catch((e) => e);
      expect(err, at).toBeInstanceOf(FsError);
      expect(err.kind, at).toBe('exists');
      expect(root.read('a.jpg'), at).toBe('theirs');
      expect(root.list(), at).toEqual(['a.jpg']);
    }
  });

  it('never overwrites an existing file (checked before any write)', async () => {
    const root = new MemDir('r');
    root.put('a.jpg', 'theirs');
    root.mkdir('dir.jpg');
    const fs = new FsaAdapter(root);
    await expect(fs.writeOutput([], 'a.jpg', bytes('ours'), { replace: false })).rejects.toMatchObject({
      kind: 'exists',
    });
    await expect(fs.writeOutput([], 'dir.jpg', bytes('ours'), { replace: true })).rejects.toMatchObject({
      kind: 'exists',
    });
    expect(root.read('a.jpg')).toBe('theirs');
    expect(root.log).toEqual([]);
  });

  it('replaces when the plan says so, and an empty leftover only while it is still empty', async () => {
    const root = new MemDir('r');
    root.put('a.JPG', 'old');
    root.put('empty.jpg', '');
    const fs = new FsaAdapter(root);
    await fs.writeOutput([], 'a.JPG', bytes('new'), { replace: true });
    expect(root.read('a.JPG')).toBe('new');
    await fs.writeOutput([], 'empty.jpg', bytes('full'), { replace: true, expectEmpty: true });
    expect(root.read('empty.jpg')).toBe('full');
    root.put('again.jpg', 'someone filled it');
    await expect(
      fs.writeOutput([], 'again.jpg', bytes('x'), { replace: true, expectEmpty: true }),
    ).rejects.toMatchObject({ kind: 'exists' });
    expect(root.read('again.jpg')).toBe('someone filled it');
  });

  it('writes directly when move() is missing, and remembers it', async () => {
    const root = new MemDir('r', { noMove: true });
    const fs = new FsaAdapter(root, { token: 't' });
    await fs.writeOutput([], 'a.jpg', bytes('jpeg'), { replace: false });
    await fs.writeOutput([], 'b.jpg', bytes('jpeg'), { replace: false });
    expect(root.list()).toEqual(['a.jpg', 'b.jpg']);
    // The probe partial is created once, then removed; afterwards direct writes only.
    expect(root.log.filter((l) => l.includes('partial'))).toHaveLength(2);
  });

  it('NotSupportedError from move() switches to direct writes; other move errors fail only that file', async () => {
    const root = new MemDir('r', { fail: { move: 'NotSupportedError' } });
    const fs = new FsaAdapter(root);
    await fs.writeOutput([], 'a.jpg', bytes('A'), { replace: false });
    expect(root.list()).toEqual(['a.jpg']);

    const root2 = new MemDir('r', { fail: { move: 'InvalidModificationError' } });
    const fs2 = new FsaAdapter(root2);
    const err = await fs2.writeOutput([], 'a.jpg', bytes('A'), { replace: false }).catch((e) => e);
    expect(err.kind).toBe('other');
    expect(root2.list()).toEqual([]);
    root2.faults.fail = {};
    await fs2.writeOutput([], 'b.jpg', bytes('B'), { replace: false });
    expect(root2.log.at(-1)).toBe('move b.jpg'); // still using move()
  });

  it('cleans up after every failing step and classifies the error', async () => {
    const cases: [Step, string, string][] = [
      ['createWritable', 'NotAllowedError', 'permission'],
      ['write', 'QuotaExceededError', 'disk-full'],
      ['close', 'QuotaExceededError', 'disk-full'],
      ['move', 'NotFoundError', 'not-found'],
      ['write', 'InvalidStateError', 'other'],
    ];
    for (const [at, name, kind] of cases) {
      for (const noMove of [false, true]) {
        const root = new MemDir('r', { fail: { [at]: name }, noMove });
        root.put('keep.txt', 'k');
        root.put('.other.jpg.zzzz-1.pixelpareto-partial', 'another writer');
        const fs = new FsaAdapter(root);
        const err = await fs.writeOutput([], 'a.jpg', bytes('x'), { replace: false }).catch((e) => e);
        if (noMove && at === 'move') {
          expect(err).toBeUndefined(); // move is never used
          continue;
        }
        expect(err, `${at} ${noMove}`).toBeInstanceOf(FsError);
        expect(err.kind, `${at} ${noMove}`).toBe(kind);
        expect(root.list(), `${at} ${noMove}`).toEqual(['.other.jpg.zzzz-1.pixelpareto-partial', 'keep.txt']);
      }
    }
  });

  it('direct writes: an empty reservation is removed, but never a file that is not empty', async () => {
    const root = new MemDir('r', { noMove: true, fail: { write: 'QuotaExceededError' } });
    const fs = new FsaAdapter(root);
    await expect(fs.writeOutput([], 'a.jpg', bytes('x'), { replace: false })).rejects.toMatchObject({
      kind: 'disk-full',
    });
    expect(root.list()).toEqual([]);

    // Another program fills the name between our check and our create.
    const root2 = new MemDir('r', { noMove: true, fail: { write: 'QuotaExceededError' } });
    root2.faults.before = (s, name) => {
      if (s === 'create' && name === 'b.jpg') root2.put('b.jpg', 'someone else');
    };
    const fs2 = new FsaAdapter(root2, { useMove: false });
    await expect(fs2.writeOutput([], 'b.jpg', bytes('x'), { replace: false })).rejects.toBeInstanceOf(FsError);
    expect(root2.read('b.jpg')).toBe('someone else');
  });

  it('reports an empty reservation it could not remove', async () => {
    const root = new MemDir('r', { noMove: true, fail: { close: 'NotAllowedError', remove: 'NotAllowedError' } });
    const err = await new FsaAdapter(root).writeOutput([], 'a.jpg', bytes('x'), { replace: false }).catch((e) => e);
    expect(err.kind).toBe('permission');
    expect(err.message).toMatch(/empty file "a.jpg" could not be removed/);
  });

  it('abort before publication at each step leaves nothing; after it the write completes', async () => {
    for (const at of ['createWritable', 'write', 'close', 'getFileHandle'] as Step[]) {
      const root = new MemDir('r');
      const ctrl = new AbortController();
      let n = 0;
      root.faults.before = (s) => {
        if (s === at && ++n === (at === 'getFileHandle' ? 3 : 1)) ctrl.abort();
      };
      const fs = new FsaAdapter(root);
      const err = await fs
        .writeOutput([], 'a.jpg', bytes('x'), { replace: false, signal: ctrl.signal })
        .catch((e) => e);
      expect(err?.name, at).toBe('AbortError');
      expect(root.list(), at).toEqual([]);
    }
    // Cancel while move() is pending: the publication is not undone.
    const root = new MemDir('r');
    const ctrl = new AbortController();
    root.faults.before = (s) => {
      if (s === 'move') ctrl.abort();
    };
    await new FsaAdapter(root).writeOutput([], 'a.jpg', bytes('x'), { replace: false, signal: ctrl.signal });
    expect(root.list()).toEqual(['a.jpg']);
  });

  it('uses a short hashed partial name for long outputs', async () => {
    const root = new MemDir('r');
    const name = `${'x'.repeat(250)}.jpg`;
    const created: string[] = [];
    root.faults.before = (s, n) => {
      if (s === 'create') created.push(n);
    };
    await new FsaAdapter(root, { token: 'tok' }).writeOutput([], name, bytes('j'), { replace: false });
    expect(root.list()).toEqual([name]);
    expect(created[0]).toMatch(/^\.pp-[0-9a-f]{8}\.jpg\.tok-1\.pixelpareto-partial$/);
    expect(new TextEncoder().encode(created[0]).length).toBeLessThanOrEqual(240);
  });
});

describe('FsaAdapter: cleanup', () => {
  it('removes only stale foreign partials and its own ones; never anything else', async () => {
    const now = 10 * STALE_PARTIAL_MS;
    const old = now - STALE_PARTIAL_MS - 1;
    const fresh = now - 1000;
    const root = new MemDir('r');
    root.put('.a.jpg.old1-1.pixelpareto-partial', 'p', old);
    root.put('.b.jpg.run2-1.pixelpareto-partial', 'p', fresh); // another run in progress
    root.put('.other', 'o', old);
    root.put('a.jpg.pixelpareto-partial', 'not hidden: not ours', old);
    root.put('photo.jpg', 'j', old);
    root.put('sub/.c.jpg.x-1.pixelpareto-partial', 'p', old);
    const fs = new FsaAdapter(root);
    await fs.enumerate(true);
    expect(await fs.removeStalePartials([[], ['sub']], now)).toEqual({ removed: 2, failed: [] });
    expect(root.list()).toEqual([
      '.b.jpg.run2-1.pixelpareto-partial',
      '.other',
      'a.jpg.pixelpareto-partial',
      'photo.jpg',
    ]);
  });

  it('removeOwnPartials removes what this writer left behind, and reports failures', async () => {
    const root = new MemDir('r');
    const fs = new FsaAdapter(root, { token: 'me' });
    // Interrupt a write after the partial exists (the page would be cancelled).
    root.faults.fail = { remove: 'NoModificationAllowedError', write: 'InvalidStateError' };
    await fs.writeOutput([], 'a.jpg', bytes('x'), { replace: false }).catch(() => undefined);
    expect(fs.ownedPartials).toHaveLength(1);
    root.put('.z.jpg.other-1.pixelpareto-partial', 'not mine');
    expect((await fs.removeOwnPartials()).failed).toEqual(['.a.jpg.me-1.pixelpareto-partial']);
    root.faults.fail = {};
    expect(await fs.removeOwnPartials()).toEqual({ removed: 1, failed: [] });
    expect(root.list()).toEqual(['.z.jpg.other-1.pixelpareto-partial']);
  });

  it('reports a vanished input as NotFoundError', async () => {
    const root = new MemDir('r');
    const err = await new FsaAdapter(root).getFile([], 'gone.tif').catch((e) => e);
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
