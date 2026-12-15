//! Writes the metadata-free base TIFFs that `scripts/make-metadata-fixtures.sh`
//! decorates with exiftool. Ignored by default; the script runs it with
//! `PIXELPARETO_FIXTURE_OUT=<dir>`.
//!
//! The TIFFs are 24×16, 16-bit RGB, uncompressed, one strip, 300 dpi, in
//! little- and big-endian byte order (written by hand so that both byte
//! orders are available; the `tiff` crate encoder only writes one).

use std::path::Path;

const W: u32 = 24;
const H: u32 = 16;

fn base_tiff(big_endian: bool) -> Vec<u8> {
    let u16b = |v: u16| {
        if big_endian {
            v.to_be_bytes()
        } else {
            v.to_le_bytes()
        }
    };
    let u32b = |v: u32| {
        if big_endian {
            v.to_be_bytes()
        } else {
            v.to_le_bytes()
        }
    };

    // Pixels: a smooth 16-bit gradient.
    let mut pixels = Vec::with_capacity((W * H * 6) as usize);
    for y in 0..H {
        for x in 0..W {
            for v in [x * 2700, y * 4000, (x + y) * 1600] {
                pixels.extend(u16b(v as u16));
            }
        }
    }

    // Layout: header (8) | IFD | values | pixels.
    const N: usize = 13;
    let ifd_len = 2 + N * 12 + 4;
    let values_at = 8 + ifd_len as u32;
    let bps_at = values_at; // 3 SHORTs = 6 bytes
    let xres_at = bps_at + 6; // RATIONAL
    let yres_at = xres_at + 8; // RATIONAL
    let pixels_at = yres_at + 8;

    let mut f = if big_endian {
        b"MM\0*".to_vec()
    } else {
        b"II*\0".to_vec()
    };
    f.extend(u32b(8));
    f.extend(u16b(N as u16));
    let mut entry = |tag: u16, ty: u16, count: u32, value: [u8; 4]| {
        f.extend(u16b(tag));
        f.extend(u16b(ty));
        f.extend(u32b(count));
        f.extend(value);
    };
    let short = |v: u16| {
        let mut a = [0u8; 4];
        a[..2].copy_from_slice(&u16b(v));
        a
    };
    entry(256, 3, 1, short(W as u16)); // ImageWidth
    entry(257, 3, 1, short(H as u16)); // ImageLength
    entry(258, 3, 3, u32b(bps_at)); // BitsPerSample
    entry(259, 3, 1, short(1)); // Compression: none
    entry(262, 3, 1, short(2)); // Photometric: RGB
    entry(273, 4, 1, u32b(pixels_at)); // StripOffsets
    entry(277, 3, 1, short(3)); // SamplesPerPixel
    entry(278, 3, 1, short(H as u16)); // RowsPerStrip
    entry(279, 4, 1, u32b(pixels.len() as u32)); // StripByteCounts
    entry(282, 5, 1, u32b(xres_at)); // XResolution
    entry(283, 5, 1, u32b(yres_at)); // YResolution
    entry(284, 3, 1, short(1)); // PlanarConfiguration: chunky
    entry(296, 3, 1, short(2)); // ResolutionUnit: inch
    f.extend(u32b(0)); // no next IFD
    assert_eq!(f.len() as u32, values_at);
    for _ in 0..3 {
        f.extend(u16b(16));
    }
    for _ in 0..2 {
        f.extend(u32b(300));
        f.extend(u32b(1));
    }
    assert_eq!(f.len() as u32, pixels_at);
    f.extend(pixels);
    f
}

#[test]
fn base_tiffs_are_readable() {
    for be in [false, true] {
        let meta = pixelpareto_core::metadata::SourceMetadata::from_tiff(&base_tiff(be)).unwrap();
        // All 13 entries but BitsPerSample, whose out-of-line value the
        // metadata parser does not need and skips unread.
        assert_eq!(meta.ifd0.entries.len(), 12);
        assert!(meta.ifd0.get(258).is_none() && meta.ifd0.get(282).is_some());
        assert!(meta.warnings.is_empty());
    }
}

#[test]
#[ignore = "fixture generator; run by scripts/make-metadata-fixtures.sh"]
fn write_base_tiffs() {
    let dir = std::env::var("PIXELPARETO_FIXTURE_OUT").expect("set PIXELPARETO_FIXTURE_OUT");
    let dir = Path::new(&dir);
    std::fs::write(dir.join("base-le.tif"), base_tiff(false)).unwrap();
    std::fs::write(dir.join("base-be.tif"), base_tiff(true)).unwrap();
}
