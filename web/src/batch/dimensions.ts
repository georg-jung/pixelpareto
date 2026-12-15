/**
 * Pixel count and whether there is an alpha channel, from a TIFF (classic or
 * BigTIFF) or PNG header, reading at most two small slices. Best-effort
 * memory estimation only (the pool's admission control); the decoder
 * validates the image.
 */

/** IFD entries read at most (the IFD slice stays below 100 KB). */
const MAX_ENTRIES = 4096;

export interface ImageInfo {
  pixels: number;
  /** Gray+alpha or RGBA (decoded with alpha, then flattened). */
  alpha: boolean;
}

export async function readImageInfo(file: File): Promise<ImageInfo | null> {
  try {
    const view = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (view.byteLength < 8) return null;
    if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
      // PNG starts with a 13-byte IHDR, width and height first.
      if (view.byteLength < 26 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
      // Color type 4: gray + alpha, 6: RGBA.
      return info(view.getUint32(16), view.getUint32(20), [4, 6].includes(view.getUint8(25)));
    }

    // TIFF: follow IFD0 once and read scalar values inline.
    const order = view.getUint16(0);
    const le = order === 0x4949;
    if (!le && order !== 0x4d4d) return null;
    const version = view.getUint16(2, le);
    let big: boolean;
    let offset: number;
    if (version === 42) {
      big = false;
      offset = view.getUint32(4, le);
    } else if (version === 43) {
      // BigTIFF: offset size 8, reserved 0, then a 64-bit IFD offset.
      if (view.byteLength < 16 || view.getUint16(4, le) !== 8 || view.getUint16(6, le) !== 0) return null;
      big = true;
      const off = view.getBigUint64(8, le);
      if (off > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      offset = Number(off);
    } else {
      return null;
    }
    const countBytes = big ? 8 : 2;
    const entryBytes = big ? 20 : 12;
    if (offset < (big ? 16 : 8) || offset + countBytes > file.size) return null;
    // Many writers put IFD0 after the image data: read it there (bounded).
    const ifdBytes = countBytes + entryBytes * MAX_ENTRIES;
    let ifdView = view;
    let ifd = offset;
    if (offset + ifdBytes > view.byteLength) {
      ifdView = new DataView(await file.slice(offset, offset + ifdBytes).arrayBuffer());
      ifd = 0;
    }
    if (ifd + countBytes > ifdView.byteLength) return null;
    const count = big ? ifdView.getBigUint64(ifd, le) : BigInt(ifdView.getUint16(ifd, le));
    if (count > BigInt(MAX_ENTRIES)) return null;
    const end = ifd + countBytes + entryBytes * Number(count);
    if (end > ifdView.byteLength) return null;
    let width = 0;
    let height = 0;
    let samples = 1;
    for (let p = ifd + countBytes; p < end; p += entryBytes) {
      const tag = ifdView.getUint16(p, le);
      if (tag !== 256 && tag !== 257 && tag !== 277) continue;
      const type = ifdView.getUint16(p + 2, le);
      const n = big ? ifdView.getBigUint64(p + 4, le) : BigInt(ifdView.getUint32(p + 4, le));
      if (n !== 1n) return null;
      const at = p + (big ? 12 : 8);
      let value: number;
      if (type === 3) value = ifdView.getUint16(at, le);
      else if (type === 4) value = ifdView.getUint32(at, le);
      else if (type === 16 && big) {
        const v = ifdView.getBigUint64(at, le);
        if (v > 0xffffffffn) return null;
        value = Number(v);
      } else return null;
      if (tag === 256) width = value;
      else if (tag === 257) height = value;
      else samples = value;
    }
    // SamplesPerPixel 2 (gray + alpha) or 4+ (RGB + alpha or extra samples).
    return info(width, height, samples === 2 || samples >= 4);
  } catch {
    // A file can disappear or become unreadable between enumeration and slicing.
    return null;
  }
}

function info(width: number, height: number, alpha: boolean): ImageInfo | null {
  const pixels = width * height;
  return pixels > 0 && Number.isSafeInteger(pixels) ? { pixels, alpha } : null;
}
