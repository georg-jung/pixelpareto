import { describe, expect, it, vi } from 'vitest';
import { BatchController } from '../../src/batch/controller';
import { readPixelCount } from '../../src/batch/dimensions';
import { autoPoolSize } from '../../src/batch/pool';
import { FallbackAdapter } from '../../src/fs/fallback';
import { defaultSettings } from '../../src/settings/model';
import { FakeWorkerFarm, flush } from '../support/fake-worker';

function tiff(le: boolean, type: number): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(42));
  view.setUint16(0, le ? 0x4949 : 0x4d4d);
  view.setUint16(2, 42, le);
  view.setUint32(4, 12, le);
  view.setUint16(12, 2, le);
  for (const [offset, tag, value] of [
    [14, 256, 6000],
    [26, 257, 4000],
  ] as const) {
    view.setUint16(offset, tag, le);
    view.setUint16(offset + 2, type, le);
    view.setUint32(offset + 4, 1, le);
    if (type === 3) view.setUint16(offset + 8, value, le);
    else view.setUint32(offset + 8, value, le);
  }
  return view.buffer;
}

function png(): ArrayBuffer {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 3000);
  view.setUint32(20, 2000);
  return bytes.buffer;
}

const read = (bytes: ArrayBuffer) => readPixelCount(new File([bytes], 'image'));

describe('readPixelCount', () => {
  it.each([true, false])('reads classic TIFF SHORT and LONG dimensions (little endian: %s)', async (le) => {
    expect(await read(tiff(le, 3))).toBe(24_000_000);
    expect(await read(tiff(le, 4))).toBe(24_000_000);
  });

  it('reads an IFD0 written after the image data, beyond the first slice', async () => {
    const le = true;
    const at = 300_000;
    const bytes = new Uint8Array(at + 30);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0x4949);
    view.setUint16(2, 42, le);
    view.setUint32(4, at, le);
    view.setUint16(at, 2, le);
    for (const [p, tag, value] of [
      [at + 2, 256, 8000],
      [at + 14, 257, 5000],
    ] as const) {
      view.setUint16(p, tag, le);
      view.setUint16(p + 2, 4, le);
      view.setUint32(p + 4, 1, le);
      view.setUint32(p + 8, value, le);
    }
    expect(await read(bytes.buffer)).toBe(40_000_000);
    // An IFD offset past the end of the file is rejected.
    view.setUint32(4, at + 1000, le);
    expect(await read(bytes.buffer)).toBeNull();
  });

  it('reads PNG IHDR and slices only the first 256 KiB', async () => {
    const file = new File([png(), new Uint8Array(300_000)], 'photo.png');
    const slice = vi.spyOn(file, 'slice');
    expect(await readPixelCount(file)).toBe(6_000_000);
    expect(slice).toHaveBeenCalledExactlyOnceWith(0, 256 * 1024);
    slice.mockImplementation(() => {
      throw new Error('unreadable');
    });
    expect(await readPixelCount(file)).toBeNull();
  });

  it('rejects truncated headers, garbage, BigTIFF and invalid IFD offsets, counts and types', async () => {
    for (const bytes of [
      tiff(true, 4).slice(0, 37),
      png().slice(0, 23),
      new ArrayBuffer(0),
      new ArrayBuffer(64),
      tiff(false, 5),
    ]) {
      expect(await read(bytes)).toBeNull();
    }
    for (const [offset, value] of [
      [2, 43],
      [4, 0xffff],
      [12, 0xffff],
      [18, 2],
      [22, 0],
      [26, 258],
    ] as const) {
      const bytes = tiff(true, 4);
      new DataView(bytes).setUint16(offset, value, true);
      expect(await read(bytes)).toBeNull();
    }
  });

  it('rejects invalid PNG signatures, chunk types, zero dimensions and unsafe products', async () => {
    for (const offset of [7, 11, 12, 16, 20]) {
      const bytes = png();
      new DataView(bytes).setUint32(offset, 0);
      expect(await read(bytes)).toBeNull();
    }
    const bytes = png();
    new Uint8Array(bytes).fill(255, 16, 24);
    expect(await read(bytes)).toBeNull();
  });
});

describe('worker sizing', () => {
  const prefs = { existingPolicy: 'skip', recursive: false } as const;
  const input = (name: string, ...parts: BlobPart[]) => ({ segments: [name], file: new File(parts, name) });

  it('uses the maximum pixel count among the 16 largest planned conversions, including on resize', async () => {
    const large = tiff(true, 4);
    const view = new DataView(large);
    view.setUint32(22, 10_000, true);
    view.setUint32(34, 10_000, true);
    const adapter = new FallbackAdapter('Folder', [
      input('small.tif', large),
      input('skip.tif', large, new ArrayBuffer(300)),
      input('skip.jpg', 'exists'),
      input('compressed.tif', large, new ArrayBuffer(10)),
      ...Array.from({ length: 15 }, (_, i) => input(`${i}.png`, png(), new ArrayBuffer(100 + i))),
    ]);
    const getFile = vi.spyOn(adapter, 'getFile');
    const farm = new FakeWorkerFarm();
    const poolSize = vi.fn((pixels: number) => autoPoolSize(16, 8, pixels));
    const ctrl = new BatchController({ createWorker: farm.create, poolSize, acquireLock: async () => () => {} });
    await ctrl.open(adapter, prefs);
    expect(getFile).toHaveBeenCalledTimes(16);
    expect(getFile).not.toHaveBeenCalledWith([], 'skip.tif');
    expect(getFile).not.toHaveBeenCalledWith([], 'small.tif');
    expect(ctrl.summary?.largestInputPixels).toBe(100_000_000);
    ctrl.start(defaultSettings(), prefs);
    await flush();
    expect(farm.active).toBe(2);
    ctrl.resizePool();
    expect(poolSize.mock.calls).toEqual([[100_000_000], [100_000_000]]);
    await ctrl.cancel();
  });

  it('falls back to largest bytes / 6 if headers are unreadable, invalid or stalled', async () => {
    vi.useFakeTimers();
    try {
      const adapter = new FallbackAdapter('Folder', [
        input('a.tif', new ArrayBuffer(600)),
        input('b.tif', 'invalid'),
        input('c.tif', 'invalid'),
      ]);
      vi.spyOn(adapter, 'getFile')
        .mockRejectedValueOnce(new Error('unreadable'))
        .mockReturnValueOnce(new Promise(() => {}));
      const ctrl = new BatchController({ createWorker: new FakeWorkerFarm().create, poolSize: () => 1 });
      const scan = ctrl.open(adapter, prefs);
      await vi.advanceTimersByTimeAsync(1000);
      await scan;
      expect(ctrl.phase).toBe('ready');
      expect(ctrl.summary?.largestInputPixels).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });
});
