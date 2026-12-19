/** Memory-budgeted admission through the controller: headers read before dispatch, estimates, limits. */

import { describe, expect, it, vi } from 'vitest';
import { BatchController } from '../../src/batch/controller';
import { autoWorkerCap, estimateJobBytes, memoryBudget } from '../../src/batch/memory';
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
 * The review's case: 24 MP TIFFs (large files) and a highly compressible
 * 100 MP panorama (a small file) in the middle of the batch.
 */
function mixedBatch() {
  const pixels = new Map<string, number>();
  const files = Array.from({ length: 20 }, (_, i) => {
    const name = `${String(i + 1).padStart(2, '0')}.tif`;
    pixels.set(name, 24_000_000);
    return input(name, tiff(6000, 4000, 1440));
  });
  pixels.set('12-pano.tif', 100_000_000);
  files.splice(12, 0, input('12-pano.tif', tiff(10_000, 10_000, 50)));
  return { adapter: folder(files), pixels };
}

function setup(workers: number, budgetBytes: number) {
  const farm = new FakeWorkerFarm();
  const ctrl = new BatchController({
    createWorker: farm.create,
    poolSize: () => workers,
    budgetBytes,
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

const peak = (names: string[], pixels: Map<string, number>) =>
  names.reduce((sum, n) => sum + estimateJobBytes(pixels.get(n) ?? 0, false), 0);

describe('memory-budgeted admission', () => {
  it('mixed batch: a compressible 100 MP panorama among 24 MP TIFFs never overcommits the budget', async () => {
    const { adapter, pixels } = mixedBatch();
    const budget = memoryBudget(8);
    // More workers than memory allows next to the panorama (4 GiB holds 11 photos, or the panorama and 8).
    const cap = 10;
    const { farm, ctrl } = setup(cap, budget);
    await ctrl.open(adapter, prefs);
    ctrl.start(defaultSettings(), prefs);
    await finishAll(farm, ctrl);
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.stats().done).toBe(21);

    const withPano = farm.concurrent.filter((names) => names.includes('12-pano.tif'));
    const without = farm.concurrent.filter((names) => !names.includes('12-pano.tif'));
    expect(withPano.length).toBeGreaterThan(0);
    for (const names of farm.concurrent) {
      expect(peak(names, pixels)).toBeLessThanOrEqual(budget);
    }
    const fitAlongside = Math.floor((budget - estimateJobBytes(100_000_000, false)) / estimateJobBytes(24e6, false));
    expect(Math.max(...withPano.map((n) => n.length))).toBe(1 + fitAlongside);
    expect(1 + fitAlongside).toBeLessThan(cap);
    // ... while the 24 MP photos alone run at the full worker count (a pool sized for the panorama: 3).
    expect(Math.max(...without.map((n) => n.length))).toBe(cap);
  });

  it('measurement and target search reserve more per photo, so fewer run at once', async () => {
    const run = async (settings: Settings) => {
      const files = Array.from({ length: 12 }, (_, i) => input(`${i + 10}.tif`, tiff(6000, 4000)));
      const { farm, ctrl } = setup(6, memoryBudget(8));
      await ctrl.open(folder(files), prefs);
      ctrl.start(settings, prefs);
      await finishAll(farm, ctrl);
      expect(ctrl.stats().done).toBe(12);
      return Math.max(...farm.concurrent.map((n) => n.length));
    };
    const measured = Math.floor(memoryBudget(8) / estimateJobBytes(24e6, true));
    expect(measured).toBeLessThan(6);
    expect(await run(defaultSettings())).toBe(6);
    expect(await run({ ...defaultSettings(), targetSsimulacra2: 85 })).toBe(measured);
    expect(await run({ ...defaultSettings(), measure: 'full' })).toBe(measured);
  });

  it('counts the input file for files much larger than their pixels (layered TIFFs)', async () => {
    // 0.5 MP each, but 30 MB on disk: decoding holds the whole file plus the samples.
    const layered = tiff(1000, 500, 30e6);
    const files = Array.from({ length: 4 }, (_, i) => input(`${i}.tif`, layered));
    const est = estimateJobBytes(5e5, false, 30e6);
    // With alpha, the RGBA samples and their flattened RGB copy are both alive while decoding.
    expect(estimateJobBytes(5e5, false, 30e6, true) - est).toBe(8 * 5e5);
    // Room for two by pixels alone, but only one with its input.
    const budget = 1.5 * est;
    expect(Math.floor(budget / estimateJobBytes(5e5, false))).toBeGreaterThanOrEqual(2);
    const { farm, ctrl } = setup(4, budget);
    await ctrl.open(folder(files), prefs);
    ctrl.start(defaultSettings(), prefs);
    await finishAll(farm, ctrl);
    expect(ctrl.stats().done).toBe(4);
    expect(Math.max(...farm.concurrent.map((n) => n.length))).toBe(1);
  });

  it('a file waiting for memory keeps the batch running across pause and resume', async () => {
    const files = [input('a.tif', tiff(6000, 4000)), input('b.tif', tiff(6000, 4000))];
    const { farm, ctrl } = setup(2, estimateJobBytes(24e6, false));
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

  it('runs a file alone whose header is unreadable', async () => {
    const files = [
      input('a.tif', tiff(6000, 4000)),
      input('b.tif', 'not a tiff'),
      input('c.tif', tiff(6000, 4000)),
      input('d.tif', tiff(6000, 4000)),
    ];
    const { farm, ctrl } = setup(4, memoryBudget(8)); // room for four 24 MP photos
    await ctrl.open(folder(files), prefs);
    ctrl.start(defaultSettings(), prefs);
    await finishAll(farm, ctrl);
    expect(ctrl.stats().done).toBe(4);
    expect(farm.concurrent.filter((n) => n.includes('b.tif'))).toEqual([['b.tif']]);
    // c and d run together after b.
    expect(farm.concurrent).toContainEqual(['c.tif', 'd.tif']);
  });
});

describe('budget and worker cap', () => {
  it('budget: half the reported device memory, at least 1 GiB, 8 GB assumed when unknown', () => {
    const gib = 1024 ** 3;
    expect(memoryBudget(8)).toBe(4 * gib);
    expect(memoryBudget(4)).toBe(2 * gib);
    expect(memoryBudget(2)).toBe(gib);
    expect(memoryBudget(0.5)).toBe(gib);
    expect(memoryBudget(undefined)).toBe(4 * gib);
    // Phones and tablets that do not say: the 1 GiB floor, not 4 GiB.
    expect(memoryBudget(undefined, true)).toBe(gib);
    expect(memoryBudget(8, true)).toBe(4 * gib);
    expect(memoryBudget(0)).toBe(4 * gib);
  });

  it('auto worker cap: one core left free, at most 6, at least 1', () => {
    expect(autoWorkerCap(16)).toBe(6);
    expect(autoWorkerCap(4)).toBe(3);
    expect(autoWorkerCap(1)).toBe(1);
    expect(autoWorkerCap(undefined)).toBe(3);
  });
});
