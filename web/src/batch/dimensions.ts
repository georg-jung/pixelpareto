/**
 * Pixel count and whether there is an alpha channel, from a TIFF (classic)
 * or PNG header, reading at most two small slices. Best-effort memory
 * estimation only; the decoder validates the image.
 */

export interface ImageInfo {
  pixels: number;
  /** Gray + alpha or RGBA (decoded with alpha, then flattened). */
  alpha: boolean;
}

export async function readImageInfo(file: File): Promise<ImageInfo | null> {
  try {
    const view = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (view.byteLength < 8) return null;
    if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
      // PNG starts with a 13-byte IHDR: width, height, bit depth, color type (4: gray + alpha, 6: RGBA).
      if (view.byteLength < 26 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
      return info(view.getUint32(16), view.getUint32(20), [4, 6].includes(view.getUint8(25)));
    }

    // Classic TIFF only. Follow IFD0 once and read scalar values inline.
    const order = view.getUint16(0);
    const le = order === 0x4949;
    if ((!le && order !== 0x4d4d) || view.getUint16(2, le) !== 42) return null;
    const offset = view.getUint32(4, le);
    if (offset < 8 || offset + 2 > file.size) return null;
    // Many writers put IFD0 after the image data: read it there (bounded:
    // at most 4096 entries of 12 bytes).
    let ifdView = view;
    let ifd = offset;
    if (offset + 2 + 12 * 4096 > view.byteLength && view.byteLength < file.size) {
      ifdView = new DataView(await file.slice(offset, offset + 2 + 12 * 4096).arrayBuffer());
      ifd = 0;
    }
    if (ifd + 2 > ifdView.byteLength) return null;
    const end = ifd + 2 + 12 * ifdView.getUint16(ifd, le);
    if (end > ifdView.byteLength) return null;
    let width = 0;
    let height = 0;
    let samples = 1;
    for (let p = ifd + 2; p < end; p += 12) {
      const tag = ifdView.getUint16(p, le);
      if (tag !== 256 && tag !== 257 && tag !== 277) continue;
      const type = ifdView.getUint16(p + 2, le);
      if ((type !== 3 && type !== 4) || ifdView.getUint32(p + 4, le) !== 1) return null;
      const value = type === 3 ? ifdView.getUint16(p + 8, le) : ifdView.getUint32(p + 8, le);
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
