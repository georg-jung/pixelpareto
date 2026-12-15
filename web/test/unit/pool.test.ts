import { describe, expect, it } from 'vitest';
import { WorkerPool } from '../../src/batch/pool';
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
    // Every job gets a fresh worker, terminated afterwards (frees its WASM memory).
    expect(t.farm.created).toBe(5);
    expect(t.farm.terminated).toBe(5);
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

/** A pool where job names map to costs, e.g. 'a:3' costs 3. */
function budgeted(size: number, budgetBytes: number, jobs: string[]) {
  const farm = new FakeWorkerFarm();
  const queue = [...jobs];
  const started: string[] = [];
  const cost = (job: string) => Number(job.split(':')[1] ?? 0);
  const pool = new WorkerPool<string>({
    size,
    budgetBytes,
    cost,
    createWorker: farm.create,
    next: () => queue.shift(),
    run: async (job, worker) => {
      started.push(job);
      await worker.convert({ name: job, input: new ArrayBuffer(1), settings: {} as never });
    },
  });
  /** Finish the running job with this name. */
  const finish = async (name: string) => {
    farm.finish(
      undefined,
      farm.pending.findIndex((p) => p.job.name === name),
    );
    await flush();
  };
  return { farm, queue, started, pool, finish };
}

describe('WorkerPool memory budget', () => {
  it('starts jobs only while their estimated peaks fit the budget', async () => {
    const t = budgeted(4, 7, ['a:3', 'b:3', 'c:3', 'd:1']);
    t.pool.pump();
    await flush();
    expect(t.started).toEqual(['a:3', 'b:3']);
    expect(t.pool.committedBytes).toBe(6);
    // c waits at the head of the line; d (which would fit) does not overtake it.
    expect(t.queue).toEqual(['d:1']);
    await t.finish('a:3');
    // Now c and d fit: 3 + 3 + 1.
    expect(t.started).toEqual(['a:3', 'b:3', 'c:3', 'd:1']);
    expect(t.pool.committedBytes).toBe(7);
  });

  it('looks up the cost of a waiting job again on every pump', async () => {
    const farm = new FakeWorkerFarm();
    const queue = ['a', 'b'];
    const costs: Record<string, number> = { a: 5, b: Number.POSITIVE_INFINITY };
    const pool = new WorkerPool<string>({
      size: 2,
      budgetBytes: 10,
      cost: (job) => costs[job] ?? 0,
      createWorker: farm.create,
      next: () => queue.shift(),
      run: async (job, worker) => {
        await worker.convert({ name: job, input: new ArrayBuffer(1), settings: {} as never });
      },
    });
    pool.pump();
    await flush();
    expect(farm.pending.map((p) => p.job.name)).toEqual(['a']);
    expect(pool.hasWaiting).toBe(true); // b: unknown, waits
    costs.b = 3; // its estimate arrives
    pool.pump();
    await flush();
    expect(farm.pending.map((p) => p.job.name)).toEqual(['a', 'b']);
  });

  it('runs a job larger than the whole budget alone instead of deadlocking', async () => {
    const t = budgeted(3, 5, ['a:2', 'b:2', 'big:10', 'c:2']);
    t.pool.pump();
    await flush();
    expect(t.started).toEqual(['a:2', 'b:2']);
    await t.finish('a:2');
    expect(t.started).toEqual(['a:2', 'b:2']); // big waits while b runs
    await t.finish('b:2');
    expect(t.started).toEqual(['a:2', 'b:2', 'big:10']);
    expect(t.pool.inFlight).toBe(1);
    expect(t.farm.concurrent.at(-1)).toEqual(['big:10']);
    await t.finish('big:10');
    expect(t.started).toEqual(['a:2', 'b:2', 'big:10', 'c:2']);
  });
});
