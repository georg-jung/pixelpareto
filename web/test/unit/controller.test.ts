import { describe, expect, it } from 'vitest';
import { BatchController } from '../../src/batch/controller';
import { FsaAdapter } from '../../src/fs/fsa';
import { defaultSettings } from '../../src/settings/model';
import { FakeWorkerFarm, flush } from '../support/fake-worker';
import { MemDir } from '../support/memfs';

function setup(files: Record<string, string>, size = 2, opts: { hasMove?: boolean } = {}) {
  const root = new MemDir('Shoot', {}, opts.hasMove ?? true);
  for (const [p, c] of Object.entries(files)) root.put(p, c);
  const farm = new FakeWorkerFarm();
  let t = 0;
  const ctrl = new BatchController({ createWorker: farm.create, poolSize: () => size, now: () => (t += 10) });
  return { root, farm, ctrl, adapter: new FsaAdapter(root) };
}

const prefs = { existingPolicy: 'skip' as const, recursive: false };

describe('BatchController', () => {
  it('plans, converts and writes, with stats', async () => {
    const { root, farm, ctrl, adapter } = setup({
      'a.tif': 'aaaa',
      'b.tif': 'bbbbbb',
      'c.tif': 'cc',
      'c.jpg': 'existing',
      'note.txt': 'x',
    });
    farm.auto = null;
    await ctrl.open(adapter, prefs);
    expect(ctrl.phase).toBe('ready');
    expect(ctrl.summary).toMatchObject({ toConvert: 2, alreadyConverted: 1, ignored: 2, totalInputBytes: 10 });
    expect(ctrl.items.map((i) => [i.input, i.output, i.status])).toEqual([
      ['a.tif', 'a.jpg', 'queued'],
      ['b.tif', 'b.jpg', 'queued'],
      ['c.tif', 'c.jpg', 'skipped'],
    ]);
    await ctrl.start(defaultSettings());
    await flush();
    expect(ctrl.items.filter((i) => i.status === 'converting')).toHaveLength(2);
    // Progress reaches the item.
    farm.pending[0]?.progress?.(2, 0.5);
    expect(ctrl.items[0]?.stage).toBe(2);
    farm.finish();
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(root.list()).toEqual(['a.jpg', 'a.tif', 'b.jpg', 'b.tif', 'c.jpg', 'c.tif', 'note.txt']);
    expect(root.read('a.jpg')).toBe('jpeg of a.tif');
    const st = ctrl.stats();
    expect(st).toMatchObject({ total: 3, done: 2, failed: 0, skipped: 1, remaining: 0, inputBytesDone: 10 });
    expect(st.outputBytesDone).toBe('jpeg of a.tif'.length + 'jpeg of b.tif'.length);
    expect(st.progress).toBe(1);
  });

  it('failed conversions are reported and can be retried', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'bad.tif': 'b' }, 1);
    await ctrl.open(adapter, prefs);
    await ctrl.start(defaultSettings());
    await flush();
    farm.finish();
    await flush();
    farm.finish({ ok: false, code: 'malformed', message: 'damaged' });
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.items[1]).toMatchObject({ status: 'failed', error: { code: 'malformed', message: 'damaged' } });
    ctrl.retryFailed();
    expect(ctrl.phase).toBe('running');
    await flush();
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.items[1]?.status).toBe('done');
    expect(ctrl.items[1]?.attempts).toBe(2);
    expect(root.list()).toContain('bad.jpg');
  });

  it('pause stops dispatching; resume continues', async () => {
    const { farm, ctrl, adapter } = setup({ 'a.tif': 'a', 'b.tif': 'b', 'c.tif': 'c' }, 1);
    await ctrl.open(adapter, prefs);
    await ctrl.start(defaultSettings());
    await flush();
    ctrl.pause();
    expect(ctrl.phase).toBe('paused');
    farm.finish();
    await flush();
    expect(ctrl.items.map((i) => i.status)).toEqual(['done', 'queued', 'queued']);
    await ctrl.resume();
    await flush();
    farm.finish();
    await flush();
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
  });

  it('cancel terminates workers, discards in-flight results and removes partials', async () => {
    const { farm, ctrl, adapter, root } = setup(
      { 'a.tif': 'a', 'b.tif': 'b', 'c.tif': 'c', '.x.jpg.pixelpareto-partial': 'old' },
      2,
    );
    await ctrl.open(adapter, prefs);
    await ctrl.start(defaultSettings());
    await flush();
    expect(root.list()).not.toContain('.x.jpg.pixelpareto-partial');
    root.put('.b.jpg.pixelpareto-partial', 'half'); // as if a write was interrupted
    await ctrl.cancel();
    expect(ctrl.phase).toBe('cancelled');
    expect(farm.terminated).toBe(2);
    expect(ctrl.items.map((i) => i.status)).toEqual(['queued', 'queued', 'queued']);
    expect(root.list()).toEqual(['a.tif', 'b.tif', 'c.tif']);
  });

  it('a revoked permission pauses the batch and requeues the file', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    await ctrl.open(adapter, prefs);
    await ctrl.start(defaultSettings());
    await flush();
    root.faults.permission = 'denied';
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('paused');
    expect(ctrl.pauseReason).toBe('permission');
    expect(ctrl.items[0]?.status).toBe('queued');
    root.faults.permission = 'granted';
    await ctrl.resume();
    await flush();
    farm.finish();
    await flush();
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(root.list()).toEqual(['a.jpg', 'a.tif', 'b.jpg', 'b.tif']);
  });

  it('a full disk pauses with its own reason; other write errors fail the file', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    await ctrl.open(adapter, prefs);
    await ctrl.start(defaultSettings());
    await flush();
    root.faults.writeError = 'QuotaExceededError';
    farm.finish();
    await flush();
    expect(ctrl.pauseReason).toBe('disk-full');
    root.faults.writeError = 'InvalidStateError';
    await ctrl.resume();
    await flush();
    farm.finish();
    await flush();
    expect(ctrl.items[0]).toMatchObject({ status: 'failed', error: { code: 'write-failed' } });
    root.faults.writeError = null;
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(root.list()).toEqual(['a.tif', 'b.jpg', 'b.tif']);
  });

  it('inputs that vanish fail; outputs that appear are skipped', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    await ctrl.open(adapter, prefs);
    root.entries.delete('a.tif');
    root.put('b.jpg', 'someone else');
    await ctrl.start(defaultSettings());
    await flush();
    expect(ctrl.items[0]).toMatchObject({ status: 'failed', error: { code: 'not-found' } });
    expect(ctrl.items[1]).toMatchObject({ status: 'skipped' });
    expect(farm.created).toBeLessThanOrEqual(1);
    expect(root.read('b.jpg')).toBe('someone else');
    expect(ctrl.phase).toBe('finished');
  });

  it('snapshot: JPEGs written during the run are never inputs, re-planning skips them', async () => {
    const { farm, ctrl, adapter } = setup({ 'a.tif': 'a' }, 1);
    farm.auto = (job) => ({
      ok: true,
      jpeg: new TextEncoder().encode(job.name).buffer as ArrayBuffer,
      report: null as never,
    });
    await ctrl.open(adapter, prefs);
    expect(ctrl.items).toHaveLength(1);
    farm.auto = null;
    await ctrl.start(defaultSettings());
    await flush();
    farm.finish();
    await flush();
    await ctrl.rescan(prefs);
    expect(ctrl.summary).toMatchObject({ toConvert: 0, alreadyConverted: 1 });
  });
});
