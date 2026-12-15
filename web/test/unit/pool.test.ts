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
    // c reuses a's worker (3), and now d fits too: 3 + 3 + 1.
    expect(t.started).toEqual(['a:3', 'b:3', 'c:3', 'd:1']);
    expect(t.farm.created).toBe(3);
    expect(t.pool.committedBytes).toBe(7);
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
    // It runs on one of the idle workers; the other one was terminated to make room.
    expect(t.farm.created).toBe(2);
    expect(t.farm.terminated).toBe(1);
    expect(t.farm.concurrent.at(-1)).toEqual(['big:10']);
    await t.finish('big:10');
    expect(t.started).toEqual(['a:2', 'b:2', 'big:10', 'c:2']);
  });

  it("keeps counting a worker's high-water mark while it is idle", async () => {
    const t = budgeted(3, 7, ['a:2']);
    t.farm.memoryFor = () => 4; // WASM memory never shrinks: the worker keeps 4
    t.pool.pump();
    await flush();
    await t.finish('a:2');
    expect(t.pool.committedBytes).toBe(4);
    t.queue.push('b:2', 'c:2', 'd:2');
    t.pool.pump();
    await flush();
    // b reuses the grown worker (4), c gets a new one (2): 6; d would make 8.
    expect(t.started).toEqual(['a:2', 'b:2', 'c:2']);
    expect(t.farm.created).toBe(2);
    expect(t.pool.committedBytes).toBe(6);
  });

  it('prefers an idle worker that already has room, and evicts idle workers when that makes a job fit', async () => {
    const t = budgeted(3, 6, ['a:2', 'b:2', 'c:1']);
    t.farm.memoryFor = (job) => Number(job.name.split(':')[1]);
    t.pool.pump();
    await flush();
    await t.finish('a:2');
    await t.finish('b:2');
    expect(t.pool.committedBytes).toBe(5); // c running (1) + two idle workers (2 + 2)
    t.queue.push('big:5');
    t.pool.pump();
    await flush();
    // On an idle worker: 1 + 2 + 5 = 8 > 6, so the other idle worker goes: 1 + 5 = 6.
    expect(t.started.at(-1)).toBe('big:5');
    expect(t.farm.terminated).toBe(1);
    expect(t.pool.committedBytes).toBe(6);
  });

  it('keeps a grown worker while the budget has room for it', async () => {
    const t = budgeted(2, 100, ['a:2', 'b:2']);
    t.farm.memoryFor = (job) => (job.name === 'b:2' ? 10 : 2);
    t.pool.pump();
    await flush();
    await t.finish('b:2'); // 10 > 2 × typical, but below its share of the budget (50)
    expect(t.farm.terminated).toBe(0);
  });

  it('a worker whose job never converted keeps no phantom high-water mark', async () => {
    const farm = new FakeWorkerFarm();
    const queue = ['a:5'];
    const pool = new WorkerPool<string>({
      size: 2,
      budgetBytes: 10,
      cost: (job) => Number(job.split(':')[1]),
      createWorker: farm.create,
      next: () => queue.shift(),
      run: async () => undefined, // e.g. the output appeared meanwhile: skipped before converting
    });
    pool.pump();
    await flush();
    expect(farm.created).toBe(1);
    expect(pool.committedBytes).toBe(0);
  });

  it('recycles a worker that grew far beyond typical jobs and its share of the budget', async () => {
    const t = budgeted(2, 16, ['a:2', 'b:2', 'c:2']);
    t.farm.memoryFor = (job) => (job.name === 'b:2' ? 10 : 2);
    t.pool.pump();
    await flush();
    await t.finish('a:2');
    expect(t.farm.terminated).toBe(0);
    await t.finish('b:2'); // reported 10 > 2 × the median job (2) and > 16 / 2
    expect(t.farm.terminated).toBe(1);
    expect(t.pool.committedBytes).toBe(2); // only c (on a's worker) is left
  });

  it('swaps a grown idle worker for a fresh one when only that makes a job fit', async () => {
    const t = budgeted(3, 7, ['big:8']);
    t.farm.memoryFor = (job) => Number(job.name.split(':')[1]);
    t.pool.pump();
    await flush();
    await t.finish('big:8'); // ran alone over budget; kept, since it is the typical job so far
    expect(t.pool.committedBytes).toBe(8);
    t.queue.push('a:3', 'b:3');
    t.pool.pump();
    await flush();
    // On the grown worker a would hold 8 > 7 and run alone; on fresh workers a and b fit (6).
    expect(t.started).toEqual(['big:8', 'a:3', 'b:3']);
    expect(t.farm.terminated).toBe(1);
    expect(t.pool.committedBytes).toBe(6);
  });

  it('counts memory a running job already reported, e.g. while its JPEG is written', async () => {
    const farm = new FakeWorkerFarm();
    const queue = ['a:4', 'b:4'];
    let release: () => void = () => undefined;
    const pool = new WorkerPool<string>({
      size: 2,
      budgetBytes: 9,
      cost: (job) => Number(job.split(':')[1]),
      createWorker: farm.create,
      next: () => queue.shift(),
      run: async (job, worker) => {
        await worker.convert({ name: job, input: new ArrayBuffer(1), settings: {} as never });
        await new Promise<void>((r) => {
          release = r; // the write is slow
        });
      },
    });
    farm.memoryFor = () => 7;
    pool.pump();
    await flush();
    expect(farm.pending).toHaveLength(2); // a and b fit at 4 + 4
    farm.finish(); // a reports 7 and starts writing
    await flush();
    expect(pool.committedBytes).toBe(7 + 4);
    release();
  });

  it('a crashed instance (reported 0) leaves no reservation behind', async () => {
    const t = budgeted(2, 10, ['a:6']);
    t.farm.memoryFor = () => 0;
    t.pool.pump();
    await flush();
    await t.finish('a:6');
    expect(t.pool.committedBytes).toBe(0);
  });

  it('a waiting job survives pause and resume', async () => {
    const t = budgeted(2, 4, ['a:3', 'b:3']);
    t.pool.pump();
    await flush();
    t.pool.pause();
    await t.finish('a:3');
    expect(t.started).toEqual(['a:3']);
    t.pool.resume();
    await flush();
    expect(t.started).toEqual(['a:3', 'b:3']);
  });
});
