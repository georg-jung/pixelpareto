import { describe, expect, it, vi } from 'vitest';
import { readImageInfo } from '../../src/batch/dimensions';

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

/** BigTIFF with IFD0 at 16; `type` 3, 4 or 16 (LONG8) for both dimensions. */
function bigTiff(le: boolean, type: number, width = 12_000, height = 9_000): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(16 + 8 + 2 * 20 + 8));
  view.setUint16(0, le ? 0x4949 : 0x4d4d);
  view.setUint16(2, 43, le);
  view.setUint16(4, 8, le);
  view.setBigUint64(8, 16n, le);
  view.setBigUint64(16, 2n, le);
  for (const [offset, tag, value] of [
    [24, 256, width],
    [44, 257, height],
  ] as const) {
    view.setUint16(offset, tag, le);
    view.setUint16(offset + 2, type, le);
    view.setBigUint64(offset + 4, 1n, le);
    if (type === 3) view.setUint16(offset + 12, value, le);
    else if (type === 4) view.setUint32(offset + 12, value, le);
    else view.setBigUint64(offset + 12, BigInt(value), le);
  }
  return view.buffer;
}

const read = async (bytes: ArrayBuffer) => (await readImageInfo(new File([bytes], 'image')))?.pixels ?? null;

describe('readImageInfo', () => {
  it.each([true, false])('reads classic TIFF SHORT and LONG dimensions (little endian: %s)', async (le) => {
    expect(await read(tiff(le, 3))).toBe(24_000_000);
    expect(await read(tiff(le, 4))).toBe(24_000_000);
  });

  it.each([true, false])('reads BigTIFF SHORT, LONG and LONG8 dimensions (little endian: %s)', async (le) => {
    expect(await read(bigTiff(le, 3, 6000, 4000))).toBe(24_000_000);
    expect(await read(bigTiff(le, 4))).toBe(108_000_000);
    expect(await read(bigTiff(le, 16))).toBe(108_000_000);
  });

  it('rejects BigTIFF with a bad header, IFD offset, entry count, value count or LONG8 overflow', async () => {
    const le = true;
    const cases: ((v: DataView) => void)[] = [
      (v) => v.setUint16(4, 4, le), // offset size must be 8
      (v) => v.setUint16(6, 1, le), // reserved must be 0
      (v) => v.setBigUint64(8, 8n, le), // IFD inside the header
      (v) => v.setBigUint64(8, 1n << 60n, le), // beyond the file
      (v) => v.setBigUint64(16, 5000n, le), // too many entries
      (v) => v.setBigUint64(16, 3n, le), // entries beyond the slice
      (v) => v.setBigUint64(28, 2n, le), // width count 2
      (v) => v.setBigUint64(36, 1n << 33n, le), // LONG8 width over 32 bits
    ];
    for (const mutate of cases) {
      const bytes = bigTiff(le, 16);
      mutate(new DataView(bytes));
      expect(await read(bytes)).toBeNull();
    }
    expect(await read(bigTiff(le, 16).slice(0, 15))).toBeNull();
  });

  it('reports an alpha channel from TIFF SamplesPerPixel and PNG color type', async () => {
    const withSamples = (samples: number) => {
      const view = new DataView(new ArrayBuffer(54));
      view.setUint16(0, 0x4949);
      view.setUint16(2, 42, true);
      view.setUint32(4, 8, true);
      view.setUint16(8, 3, true);
      for (const [i, tag, value] of [
        [0, 256, 6000],
        [1, 257, 4000],
        [2, 277, samples],
      ] as const) {
        const p = 10 + 12 * i;
        view.setUint16(p, tag, true);
        view.setUint16(p + 2, 3, true);
        view.setUint32(p + 4, 1, true);
        view.setUint16(p + 8, value, true);
      }
      return new File([view.buffer], 'image');
    };
    for (const [samples, alpha] of [
      [1, false],
      [2, true],
      [3, false],
      [4, true],
    ] as const) {
      expect(await readImageInfo(withSamples(samples))).toEqual({ pixels: 24_000_000, alpha });
    }
    for (const [colorType, alpha] of [
      [2, false],
      [4, true],
      [6, true],
    ] as const) {
      const bytes = png();
      new DataView(bytes).setUint8(25, colorType);
      expect(await readImageInfo(new File([bytes], 'image'))).toEqual({ pixels: 6_000_000, alpha });
    }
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
    expect(await readImageInfo(file)).toEqual({ pixels: 6_000_000, alpha: false });
    expect(slice).toHaveBeenCalledExactlyOnceWith(0, 256 * 1024);
    slice.mockImplementation(() => {
      throw new Error('unreadable');
    });
    expect(await readImageInfo(file)).toBeNull();
  });

  it('rejects truncated headers, garbage, unknown versions and invalid IFD offsets, counts and types', async () => {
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
