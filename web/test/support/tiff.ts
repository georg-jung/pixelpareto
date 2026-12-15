/**
 * Minimal synthetic TIFF writer for tests: little-endian, uncompressed,
 * one strip, RGB or gray, 8 or 16 bits per sample. Pixels are a smooth
 * gradient with deterministic texture, roughly photo-like.
 */

export interface TiffOptions {
  width: number;
  height: number;
  bits?: 8 | 16;
  channels?: 1 | 3;
  /** Varies the pattern so different files have different pixels. */
  seed?: number;
}

export function makeTiff(o: TiffOptions): Uint8Array<ArrayBuffer> {
  // Self-contained (no references outside this function) so that browser
  // tests can run it inside the page via page.evaluate(makeTiff, options).
  function pixelValue(x: number, y: number, c: number, w: number, h: number, seed: number): number {
    const gx = x / Math.max(1, w - 1);
    const gy = y / Math.max(1, h - 1);
    const base = c === 0 ? gx : c === 1 ? gy : 1 - (gx + gy) / 2;
    // Deterministic hash noise.
    let n = (x * 374761393 + y * 668265263 + c * 2147483647 + seed * 974711) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    const noise = ((n ^ (n >>> 16)) & 0xffff) / 0xffff - 0.5;
    const ring = 0.08 * Math.sin((gx * 9 + gy * 5 + seed) * Math.PI);
    return Math.min(1, Math.max(0, 0.1 + 0.8 * base + ring + 0.03 * noise));
  }

  const { width: w, height: h } = o;
  const bits = o.bits ?? 16;
  const ch = o.channels ?? 3;
  const seed = o.seed ?? 1;
  const bps = bits / 8;
  const dataLen = w * h * ch * bps;

  const entries: [tag: number, type: number, count: number, value: number | number[]][] = [];
  const SHORT = 3;
  const LONG = 4;
  // Extra data (BitsPerSample array) placed after the IFD.
  const numEntries = 11;
  const ifdOffset = 8;
  const ifdSize = 2 + numEntries * 12 + 4;
  let extra = ifdOffset + ifdSize;
  const bpsOffset = extra;
  if (ch === 3) extra += 6;
  const dataOffset = extra + (extra % 2);

  entries.push([256, LONG, 1, w]); // ImageWidth
  entries.push([257, LONG, 1, h]); // ImageLength
  entries.push([258, SHORT, ch, ch === 3 ? bpsOffset : bits]); // BitsPerSample
  entries.push([259, SHORT, 1, 1]); // Compression: none
  entries.push([262, SHORT, 1, ch === 3 ? 2 : 1]); // Photometric: RGB / BlackIsZero
  entries.push([273, LONG, 1, dataOffset]); // StripOffsets
  entries.push([274, SHORT, 1, 1]); // Orientation
  entries.push([277, SHORT, 1, ch]); // SamplesPerPixel
  entries.push([278, LONG, 1, h]); // RowsPerStrip
  entries.push([279, LONG, 1, dataLen]); // StripByteCounts
  entries.push([284, SHORT, 1, 1]); // PlanarConfiguration: chunky

  const buf = new Uint8Array(dataOffset + dataLen);
  const dv = new DataView(buf.buffer);
  buf[0] = 0x49;
  buf[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifdOffset, true);
  dv.setUint16(ifdOffset, numEntries, true);
  entries.forEach(([tag, type, count, value], i) => {
    const p = ifdOffset + 2 + i * 12;
    dv.setUint16(p, tag, true);
    dv.setUint16(p + 2, type, true);
    dv.setUint32(p + 4, count, true);
    if (type === SHORT && count === 1) dv.setUint16(p + 8, value as number, true);
    else dv.setUint32(p + 8, value as number, true);
  });
  dv.setUint32(ifdOffset + 2 + numEntries * 12, 0, true);
  if (ch === 3) for (let i = 0; i < 3; i++) dv.setUint16(bpsOffset + i * 2, bits, true);

  let p = dataOffset;
  const max = bits === 16 ? 65535 : 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < ch; c++) {
        const v = Math.round(pixelValue(x, y, c, w, h, seed) * max);
        if (bits === 16) {
          dv.setUint16(p, v, true);
          p += 2;
        } else {
          buf[p++] = v;
        }
      }
    }
  }
  return buf;
}

/** Bytes that are not an image at all. */
export function notAnImage(): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode('This is a text file pretending to be a TIFF.\n');
}

/** A TIFF whose pixel data is cut off. */
export function truncatedTiff(): Uint8Array<ArrayBuffer> {
  const t = makeTiff({ width: 64, height: 64, seed: 9 });
  return t.slice(0, 400);
}
