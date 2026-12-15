/**
 * Tiny Exif/TIFF IFD0 reader for tests: enough to check which tags a JPEG
 * (APP1 "Exif") or a TIFF carries. Not a general parser.
 */

export interface Ifd {
  tags: Map<number, { type: number; count: number; value: number; offset: number }>;
  ascii(tag: number): string | null;
}

/** Parse IFD0 of TIFF-structured bytes (starting at the byte-order mark). */
export function readIfd0(tiff: Uint8Array): Ifd {
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const le = tiff[0] === 0x49;
  const u16 = (o: number) => dv.getUint16(o, le);
  const u32 = (o: number) => dv.getUint32(o, le);
  const ifd = u32(4);
  const n = u16(ifd);
  const tags: Ifd['tags'] = new Map();
  for (let i = 0; i < n; i++) {
    const p = ifd + 2 + i * 12;
    const type = u16(p + 2);
    tags.set(u16(p), { type, count: u32(p + 4), value: type === 3 ? u16(p + 8) : u32(p + 8), offset: p + 8 });
  }
  return {
    tags,
    ascii(tag) {
      const t = tags.get(tag);
      if (t?.type !== 2) return null;
      const start = t.count <= 4 ? t.offset : t.value;
      const bytes = tiff.subarray(start, start + t.count);
      return new TextDecoder().decode(bytes).replace(/\0+$/, '');
    },
  };
}

/** APP segments of a JPEG: marker and payload. */
export function jpegSegments(jpeg: Uint8Array): { marker: number; data: Uint8Array }[] {
  const out: { marker: number; data: Uint8Array }[] = [];
  let p = 2;
  while (p + 4 <= jpeg.length && jpeg[p] === 0xff) {
    const marker = jpeg[p + 1] as number;
    if (marker === 0xda) break; // start of scan
    const len = ((jpeg[p + 2] as number) << 8) | (jpeg[p + 3] as number);
    out.push({ marker, data: jpeg.subarray(p + 4, p + 2 + len) });
    p += 2 + len;
  }
  return out;
}

/** IFD0 of the JPEG's Exif APP1 segment, or null. */
export function jpegExif(jpeg: Uint8Array): Ifd | null {
  const seg = jpegSegments(jpeg).find(
    (s) => s.marker === 0xe1 && new TextDecoder().decode(s.data.subarray(0, 6)) === 'Exif\0\0',
  );
  return seg ? readIfd0(seg.data.subarray(6)) : null;
}

export const TAG = {
  Make: 0x010f,
  Model: 0x0110,
  Artist: 0x013b,
  Copyright: 0x8298,
  ExifIfd: 0x8769,
  GpsIfd: 0x8825,
} as const;
