/** Memory-budgeted admission through the controller: headers read before dispatch, estimates, limits. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchController, DIMENSIONS_TIMEOUT_MS } from '../../src/batch/controller';
import {
  autoWorkerCap,
  estimateJobBytes,
  type JobMode,
  memoryBudget,
  TYPICAL_INPUT_PIXELS,
  typicalAutoWorkers,
} from '../../src/batch/memory';
import { FsaAdapter } from '../../src/fs/fsa';
import { defaultSettings, type Settings } from '../../src/settings/model';
import { FakeWorkerFarm, flush } from '../support/fake-worker';
import { MemDir } from '../support/memfs';

const prefs = { existingPolicy: 'skip', recursive: false } as const;

/** A classic little-endian TIFF header with these dimensions, padded to `bytes`. */
function tiff(width: number, height: number, bytes = 42): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(Math.max(42, bytes)));
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 12, true);
  view.setUint16(12, 2, true);
  for (const [offset, tag, value] of [
    [14, 256, width],
    [26, 257, height],
  ] as const) {
    view.setUint16(offset, tag, true);
    view.setUint16(offset + 2, 4, true);
    view.setUint32(offset + 4, 1, true);
    view.setUint32(offset + 8, value, true);
  }
  return view.buffer;
}

type Input = [name: string, content: ArrayBuffer | string];
const input = (name: string, content: ArrayBuffer | string): Input => [name, content];

function folder(files: Input[]): FsaAdapter {
  const root = new MemDir('Shoot');
  for (const [name, content] of files) root.put(name, typeof content === 'string' ? content : new Uint8Array(content));
  return new FsaAdapter(root, { token: 'tk' });
}

/**
 * The review's case: sixteen 24 MP TIFFs (large files) and a highly
 * compressible 100 MP panorama (a small file) in the middle of the batch.
 */
function mixedBatch() {
  const pixels = new Map<string, number>();
  const files = Array.from({ length: 16 }, (_, i) => {
    const name = `${String(i + 1).padStart(2, '0')}.tif`;
    pixels.set(name, 24_000_000);
    return input(name, tiff(6000, 4000, 1440));
  });
  pixels.set('08-pano.tif', 100_000_000);
  files.splice(8, 0, input('08-pano.tif', tiff(10_000, 10_000, 50)));
  return { adapter: folder(files), pixels };
}

function setup(workers: number, budgetBytes: number) {
  const farm = new FakeWorkerFarm();
  const ctrl = new BatchController({
    createWorker: farm.create,
    poolLimits: () => ({ workers, budgetBytes }),
    acquireLock: async () => () => {},
  });
  return { farm, ctrl };
}

/** Finish the oldest running job until the batch is over (header reads are real async file reads). */
async function finishAll(farm: FakeWorkerFarm, ctrl: BatchController) {
  for (let i = 0; i < 500 && ctrl.phase !== 'finished'; i++) {
    await flush();
    if (farm.pending.length) farm.finish();
  }
}

const peak = (names: string[], pixels: Map<string, number>, mode: JobMode) =>
  names.reduce((sum, n) => sum + estimateJobBytes(pixels.get(n) ?? 0, mode), 0);

afterEach(() => {
  vi.useRealTimers();
});

describe('memory-budgeted admission', () => {
  it('mixed batch: a compressible 100 MP panorama among 24 MP TIFFs never overcommits the budget', async () => {
    const { adapter, pixels } = mixedBatch();
    const budget = memoryBudget(8);
    const cap = autoWorkerCap(16);
    const { farm, ctrl } = setup(cap, budget);
    // Workers report their real high-water mark: a bit below the estimate.
    farm.memoryFor = (job) => Math.round(0.9 * estimateJobBytes(pixels.get(job.name) ?? 0, 'plain'));
    await ctrl.open(adapter, prefs);
    ctrl.start(defaultSettings(), prefs);
    await finishAll(farm, ctrl);
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.stats().done).toBe(17);

    const withPano = farm.concurrent.filter((names) => names.includes('08-pano.tif'));
    const without = farm.concurrent.filter((names) => !names.includes('08-pano.tif'));
    expect(withPano.length).toBeGreaterThan(0);
    for (const names of farm.concurrent) {
      expect(peak(names, pixels, 'plain')).toBeLessThanOrEqual(budget);
    }
    // Sizing the pool for the panorama would allow this many workers for the whole batch:
    const sizedForLargest = Math.floor(budget / estimateJobBytes(100_000_000, 'plain'));
    const fitAlongside = Math.floor(
      (budget - estimateJobBytes(100_000_000, 'plain')) / estimateJobBytes(24e6, 'plain'),
    );
    expect(Math.max(...withPano.map((n) => n.length))).toBeLessThanOrEqual(1 + fitAlongside);
    // ... while the 24 MP photos alone run at the full worker count.
    const typical = typicalAutoWorkers(16, 8);
    expect(Math.max(...without.map((n) => n.length))).toBe(typical);
    expect(typical).toBeGreaterThan(sizedForLargest);
  });

  it('the old sizing by byte size would have run six workers where the budget allows two', () => {
    // Documented regression: the sixteen largest files by bytes are all 24 MP.
    const budget = memoryBudget(8);
    expect(Math.floor(budget / estimateJobBytes(24_000_000, 'plain'))).toBeGreaterThanOrEqual(6);
    expect(Math.floor(budget / estimateJobBytes(100_000_000, 'plain'))).toBeLessThanOrEqual(2);
  });

  it('target and measure modes reserve more per photo, so fewer run at once', async () => {
    const run = async (settings: Settings) => {
      const files = Array.from({ length: 12 }, (_, i) => input(`${i + 10}.tif`, tiff(6000, 4000)));
      const { farm, ctrl } = setup(6, memoryBudget(8));
      await ctrl.open(folder(files), prefs);
      ctrl.start(settings, prefs);
      await finishAll(farm, ctrl);
      expect(ctrl.stats().done).toBe(12);
      return Math.max(...farm.concurrent.map((n) => n.length));
    };
    const budget = memoryBudget(8);
    const plain = await run(defaultSettings());
    const target = await run({ ...defaultSettings(), targetSsimulacra2: 85 });
    const measure = await run({ ...defaultSettings(), measure: 'full' });
    expect(plain).toBe(Math.min(6, Math.floor(budget / estimateJobBytes(24e6, 'plain'))));
    expect(target).toBe(Math.min(6, Math.floor(budget / estimateJobBytes(24e6, 'target'))));
    expect(measure).toBe(Math.min(6, Math.floor(budget / estimateJobBytes(24e6, 'measure'))));
    expect(target).toBeLessThan(plain);
    expect(measure).toBeLessThan(plain);
  });

  it('counts the input file for files much larger than their pixels (layered TIFFs)', async () => {
    // 0.5 MP each, but 30 MB on disk: decoding holds the whole file plus the samples.
    const files = Array.from({ length: 4 }, (_, i) => input(`${i}.tif`, tiff(1000, 500, 30e6)));
    const est = estimateJobBytes(5e5, 'plain', 30e6);
    expect(est).toBe(48 * 1024 ** 2 + 30e6 + 6 * 5e5);
    expect(est).toBeGreaterThan(estimateJobBytes(5e5, 'plain'));
    // Room for two by pixels alone, but only one with its input.
    const budget = 1.5 * est;
    expect(Math.floor(budget / estimateJobBytes(5e5, 'plain'))).toBeGreaterThanOrEqual(2);
    const { farm, ctrl } = setup(4, budget);
    await ctrl.open(folder(files), prefs);
    ctrl.start(defaultSettings(), prefs);
    await finishAll(farm, ctrl);
    expect(ctrl.stats().done).toBe(4);
    expect(Math.max(...farm.concurrent.map((n) => n.length))).toBe(1);
  });

  it('a photo larger than the whole budget still runs (alone)', async () => {
    const files = [
      input('a.tif', tiff(6000, 4000)),
      input('b.tif', tiff(11_000, 10_000)),
      input('c.tif', tiff(6000, 4000)),
    ];
    const { farm, ctrl } = setup(4, estimateJobBytes(50_000_000, 'plain'));
    await ctrl.open(folder(files), prefs);
    ctrl.start(defaultSettings(), prefs);
    await finishAll(farm, ctrl);
    expect(ctrl.stats().done).toBe(3);
    expect(farm.concurrent.filter((n) => n.includes('b.tif'))).toEqual([['b.tif']]);
  });

  it('a file waiting for memory keeps the batch running across pause and resume', async () => {
    const files = [input('a.tif', tiff(6000, 4000)), input('b.tif', tiff(6000, 4000))];
    const { farm, ctrl } = setup(2, estimateJobBytes(24e6, 'plain'));
    await ctrl.open(folder(files), prefs);
    ctrl.start(defaultSettings(), prefs);
    for (let i = 0; i < 50 && farm.pending.length === 0; i++) await flush();
    expect(farm.pending.map((p) => p.job.name)).toEqual(['a.tif']); // b waits for memory
    ctrl.pause();
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('paused');
    await ctrl.resume();
    expect(ctrl.phase).toBe('running');
    await flush();
    expect(farm.pending.map((p) => p.job.name)).toEqual(['b.tif']);
    expect(ctrl.phase).toBe('running');
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.stats().done).toBe(2);
  });

  it('the worker count is an upper bound even with memory to spare', async () => {
    const files = Array.from({ length: 8 }, (_, i) => input(`${i}.png`, tiff(100, 100)));
    const { farm, ctrl } = setup(2, Number.POSITIVE_INFINITY);
    await ctrl.open(folder(files), prefs);
    ctrl.start(defaultSettings(), prefs);
    await finishAll(farm, ctrl);
    expect(farm.maxActive).toBe(2);
  });

  it('reads headers shortly before dispatch, not while planning', async () => {
    const { adapter } = mixedBatch();
    const getFile = vi.spyOn(adapter, 'getFile');
    const { farm, ctrl } = setup(1, Number.POSITIVE_INFINITY);
    await ctrl.open(adapter, prefs);
    expect(getFile).not.toHaveBeenCalled();
    ctrl.start(defaultSettings(), prefs);
    await flush();
    // One file converting; headers read for a few files ahead only.
    expect(farm.pending).toHaveLength(1);
    expect(getFile.mock.calls.length).toBeLessThanOrEqual(1 + 4 + 1);
    await ctrl.cancel();
  });

  it('assumes an uncompressed 16-bit file (at least 24 MP) when a header is unreadable or stalls', async () => {
    vi.useFakeTimers();
    const big = 6 * 60_000_000; // an unreadable 360 MB file: assume 60 MP
    const files = [
      input('a.tif', 'not a tiff'),
      input('b.tif', new ArrayBuffer(big)),
      input('c.tif', tiff(6000, 4000)),
    ];
    const adapter = folder(files);
    const real = adapter.getFile.bind(adapter);
    vi.spyOn(adapter, 'getFile').mockImplementation(async (dir, name) => {
      // c's header read never settles the first time.
      if (name === 'c.tif' && !stalled) {
        stalled = true;
        return new Promise(() => {});
      }
      return real(dir, name);
    });
    let stalled = false;
    // Room for a 24 MP and a 60 MP photo together, not for two 60 MP ones.
    const budget = estimateJobBytes(TYPICAL_INPUT_PIXELS, 'plain') + estimateJobBytes(60_000_000, 'plain');
    const { farm, ctrl } = setup(3, budget);
    await ctrl.open(adapter, prefs);
    ctrl.start(defaultSettings(), prefs);
    await vi.advanceTimersByTimeAsync(10);
    // a (unreadable, small: 24 MP) and b (unreadable, 60 MP) fit together; c waits for its header.
    expect(farm.pending.map((p) => p.job.name)).toEqual(['a.tif', 'b.tif']);
    farm.finish();
    await vi.advanceTimersByTimeAsync(DIMENSIONS_TIMEOUT_MS);
    // c's read timed out: it is assumed to be 24 MP and starts next to b.
    expect(farm.pending.map((p) => p.job.name)).toEqual(['b.tif', 'c.tif']);
    farm.finish();
    farm.finish();
    await vi.advanceTimersByTimeAsync(10);
    expect(ctrl.phase).toBe('finished');
  });
});
