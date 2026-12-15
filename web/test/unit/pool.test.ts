import { describe, expect, it } from 'vitest';
import { autoPoolSize, estimateWorkerBytes, WorkerPool } from '../../src/batch/pool';
import { FakeWorkerFarm, flush } from '../support/fake-worker';

function setup(size: number, jobs: string[]) {
  const farm = new FakeWorkerFarm();
  const queue = [...jobs];
  const started: string[] = [];
  const finished: string[] = [];
  let drains = 0;
  const pool = new WorkerPool<string>({
    size,
    createWorker: farm.create,
    next: () => queue.shift(),
    run: async (job, worker, signal) => {
      started.push(job);
      const r = await worker.convert({ name: job, input: new ArrayBuffer(1), settings: {} as never });
      if (!signal.aborted && r.ok) finished.push(job);
    },
    onDrain: () => {
      drains += 1;
    },
  });
  return { farm, queue, started, finished, pool, drains: () => drains };
}

describe('WorkerPool', () => {
  it('never runs more jobs than slots and pulls the next job only when a slot frees', async () => {
    const t = setup(2, ['a', 'b', 'c', 'd', 'e']);
    t.pool.pump();
    await flush();
    expect(t.started).toEqual(['a', 'b']);
    expect(t.queue).toEqual(['c', 'd', 'e']);
    t.farm.finish();
    await flush();
    expect(t.started).toEqual(['a', 'b', 'c']);
    while (t.farm.pending.length) {
      t.farm.finish();
      await flush();
    }
    expect(t.finished.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(t.farm.maxActive).toBe(2);
    expect(t.farm.created).toBe(2); // workers are reused
    expect(t.drains()).toBeGreaterThanOrEqual(1);
  });

  it('pause lets in-flight jobs finish but starts nothing new; resume continues', async () => {
    const t = setup(2, ['a', 'b', 'c', 'd']);
    t.pool.pump();
    await flush();
    t.pool.pause();
    t.farm.finish();
    t.farm.finish();
    await flush();
    expect(t.finished.sort()).toEqual(['a', 'b']);
    expect(t.started).toHaveLength(2);
    expect(t.pool.inFlight).toBe(0);
    t.pool.resume();
    await flush();
    expect(t.started).toEqual(['a', 'b', 'c', 'd']);
  });

  it('cancel terminates workers at once and discards results; the pool is reusable', async () => {
    const t = setup(3, ['a', 'b', 'c', 'd']);
    t.pool.pump();
    await flush();
    t.pool.pause();
    await t.pool.cancel();
    expect(t.farm.terminated).toBe(3);
    expect(t.finished).toEqual([]);
    expect(t.pool.inFlight).toBe(0);
    t.pool.resume();
    await flush();
    expect(t.started).toEqual(['a', 'b', 'c', 'd']);
    expect(t.farm.created).toBe(4);
  });

  it('resize shrinks and grows the number of slots', async () => {
    const t = setup(1, ['a', 'b', 'c', 'd']);
    t.pool.pump();
    await flush();
    expect(t.started).toEqual(['a']);
    t.pool.resize(3);
    await flush();
    expect(t.started).toEqual(['a', 'b', 'c']);
    t.pool.resize(1);
    t.farm.finish();
    t.farm.finish();
    await flush();
    expect(t.pool.inFlight).toBe(1);
  });

  it('a job whose worker cannot be created is reported, and the pool goes on', async () => {
    const t = setup(1, ['a', 'b']);
    const errors: string[] = [];
    let fail = true;
    const create = t.farm.create;
    const pool = new WorkerPool<string>({
      size: 1,
      createWorker: () => {
        if (fail) {
          fail = false;
          throw new Error('blocked');
        }
        return create();
      },
      next: () => t.queue.shift(),
      run: async (job, worker) => {
        t.started.push(job);
        await worker.convert({ name: job, input: new ArrayBuffer(1), settings: {} as never });
      },
      onError: (job) => errors.push(job),
    });
    pool.pump();
    await flush();
    expect(errors).toEqual(['a']);
    expect(t.started).toEqual(['b']);
  });

  it('a retried job runs again', async () => {
    const t = setup(1, ['a']);
    t.pool.pump();
    await flush();
    t.farm.finish({ ok: false, code: 'x', message: 'x' });
    await flush();
    expect(t.finished).toEqual([]);
    t.queue.push('a');
    t.pool.pump();
    await flush();
    t.farm.finish();
    await flush();
    expect(t.finished).toEqual(['a']);
  });
});

describe('autoPoolSize', () => {
  it('leaves a core free, caps at 6, at least 1', () => {
    expect(autoPoolSize(8, 8)).toBe(6);
    expect(autoPoolSize(4, 8)).toBe(3);
    expect(autoPoolSize(1, 8)).toBe(1);
    expect(autoPoolSize(undefined, undefined)).toBe(3);
  });

  it('fits workers × estimated peak into max(1 GB, half the device memory)', () => {
    const mp24 = 144_000_000; // 24 MP 16-bit RGB, ~0.5 GB per worker
    expect(estimateWorkerBytes(mp24)).toBeGreaterThan(450 * 2 ** 20);
    expect(autoPoolSize(16, 8, mp24)).toBe(6); // 4 GB budget → 8, capped at 6
    expect(autoPoolSize(16, 4, mp24)).toBe(4); // 2 GB → 4
    expect(autoPoolSize(16, 2, mp24)).toBe(2); // 1 GB minimum budget → 2
    expect(autoPoolSize(16, 0.5, mp24)).toBe(2);
    const mp100 = 600_000_000; // 100 MP, ~1.7 GB per worker
    expect(autoPoolSize(16, 8, mp100)).toBe(2);
    expect(autoPoolSize(16, 2, mp100)).toBe(1);
    expect(autoPoolSize(16, undefined, mp100)).toBe(2); // 8 assumed
  });
});
