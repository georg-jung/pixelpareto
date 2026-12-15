/**
 * Pixel count from a TIFF (classic) or PNG header, reading at most two small
 * slices. Best-effort memory sizing only; the decoder validates the image.
 */
export async function readPixelCount(file: File): Promise<number | null> {
  try {
    const view = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (view.byteLength < 8) return null;
    if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
      // PNG starts with a 13-byte IHDR, width and height first.
      if (view.byteLength < 24 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
      return pixels(view.getUint32(16), view.getUint32(20));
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
    if (offset + 2 + 12 * 4096 > view.byteLength) {
      ifdView = new DataView(await file.slice(offset, offset + 2 + 12 * 4096).arrayBuffer());
      ifd = 0;
    }
    if (ifd + 2 > ifdView.byteLength) return null;
    const end = ifd + 2 + 12 * ifdView.getUint16(ifd, le);
    if (end > ifdView.byteLength) return null;
    let width = 0;
    let height = 0;
    for (let p = ifd + 2; p < end; p += 12) {
      const tag = ifdView.getUint16(p, le);
      if (tag !== 256 && tag !== 257) continue;
      const type = ifdView.getUint16(p + 2, le);
      if ((type !== 3 && type !== 4) || ifdView.getUint32(p + 4, le) !== 1) return null;
      const value = type === 3 ? ifdView.getUint16(p + 8, le) : ifdView.getUint32(p + 8, le);
      if (tag === 256) width = value;
      else height = value;
    }
    return pixels(width, height);
  } catch {
    // A file can disappear or become unreadable between enumeration and slicing.
    return null;
  }
}

function pixels(width: number, height: number): number | null {
  const count = width * height;
  return count > 0 && Number.isSafeInteger(count) ? count : null;
}
