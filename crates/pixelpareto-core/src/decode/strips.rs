//! Fast path for striped Deflate ("ZIP") TIFFs, the layout Lightroom
//! writes.
//!
//! The `tiff` crate decodes each strip through a streaming reader
//! (flate2/miniz_oxide with a 32 KB ring window, copied out afterwards),
//! then converts byte order and undoes the horizontal predictor in a
//! second, byte-wise pass. Here each strip is inflated in one call straight
//! into its place in the final sample buffer, and byte order and predictor
//! are fixed in one pass over the strip while it is still in cache. On a
//! 24 MP 16-bit ZIP export this takes about 30 % less time natively and
//! 20 % less in WebAssembly (docs/benchmarks.md); what remains is inflate
//! itself.
//!
//! Only plain cases take this path: Deflate, strips, 8/16-bit unsigned
//! samples, predictor none or horizontal, BlackIsZero or RGB, consistent
//! strip tables, a pixel stride of exactly the color channels plus at most
//! one alpha or extra channel. Everything else returns `None` and goes
//! through the `tiff` crate as before. The output is bit-identical to the
//! `tiff` crate's and libtiff's (tests/external_tools.rs,
//! tests/decode_edge_cases.rs).

use super::Samples;
use crate::{Error, Result};

/// Everything needed to decode the strips, read from the directory.
#[derive(Debug, Clone)]
pub(super) struct StripLayout {
    pub width: u32,
    pub height: u32,
    /// Stored samples per pixel, including any alpha or extra channel.
    pub samples_per_pixel: usize,
    /// 8 or 16.
    pub bits: u8,
    /// PlanarConfiguration 2: one set of strips per sample (plane).
    pub planar: bool,
    pub big_endian: bool,
    pub horizontal_predictor: bool,
    pub rows_per_strip: u32,
    pub offsets: Vec<u64>,
    pub byte_counts: Vec<u64>,
}

impl StripLayout {
    /// Validate the strip tables; `None` means "not for the fast path".
    fn check(&self) -> Option<Geometry> {
        if !(self.bits == 8 || self.bits == 16)
            || self.width == 0
            || self.height == 0
            || self.samples_per_pixel == 0
            || self.rows_per_strip == 0
        {
            return None;
        }
        let rows_per_strip = self.rows_per_strip.min(self.height) as usize;
        let strips_per_plane = (self.height as usize).div_ceil(rows_per_strip);
        let planes = if self.planar {
            self.samples_per_pixel
        } else {
            1
        };
        let n = strips_per_plane.checked_mul(planes)?;
        if self.offsets.len() != n || self.byte_counts.len() != n {
            return None;
        }
        // Samples per pixel within one strip: the predictor's lookback.
        let lookback = self.samples_per_pixel / planes;
        if lookback > 4 {
            return None;
        }
        let row_samples = (self.width as usize).checked_mul(lookback)?;
        let plane_samples = row_samples.checked_mul(self.height as usize)?;
        let total = plane_samples.checked_mul(planes)?;
        Some(Geometry {
            rows_per_strip,
            strips_per_plane,
            row_samples,
            plane_samples,
            total,
            lookback,
        })
    }
}

struct Geometry {
    rows_per_strip: usize,
    strips_per_plane: usize,
    row_samples: usize,
    plane_samples: usize,
    total: usize,
    lookback: usize,
}

/// Decode all strips into interleaved (or, for planar files, plane after
/// plane) native-endian samples, exactly as `tiff::Decoder::read_image`
/// would. `Ok(None)` if the layout is not one this path handles or a strip
/// does not inflate cleanly: the caller then decodes the whole image with
/// the `tiff` crate, which keeps its leniency and its error messages for
/// damaged or unusual streams (and costs time only for those).
pub(super) fn decode(file: &[u8], layout: &StripLayout) -> Result<Option<Samples>> {
    let Some(geo) = layout.check() else {
        return Ok(None);
    };
    Ok(match layout.bits {
        8 => decode_typed::<u8>(file, layout, &geo)?.map(Samples::U8),
        _ => decode_typed::<u16>(file, layout, &geo)?.map(Samples::U16),
    })
}

/// A sample type the strips decode into.
trait Sample: bytemuck::Pod + Default {
    fn to_native(self, big_endian: bool) -> Self;
    fn wrapping_add(self, other: Self) -> Self;
}

impl Sample for u8 {
    #[inline(always)]
    fn to_native(self, _: bool) -> Self {
        self
    }
    #[inline(always)]
    fn wrapping_add(self, other: Self) -> Self {
        u8::wrapping_add(self, other)
    }
}

impl Sample for u16 {
    #[inline(always)]
    fn to_native(self, big_endian: bool) -> Self {
        if big_endian {
            u16::from_be(self)
        } else {
            u16::from_le(self)
        }
    }
    #[inline(always)]
    fn wrapping_add(self, other: Self) -> Self {
        u16::wrapping_add(self, other)
    }
}

fn decode_typed<T: Sample>(
    file: &[u8],
    layout: &StripLayout,
    geo: &Geometry,
) -> Result<Option<Vec<T>>> {
    let mut out: Vec<T> = Vec::new();
    out.try_reserve_exact(geo.total).map_err(|_| {
        Error::OutOfMemory(format!(
            "{} MB for TIFF pixels",
            (geo.total * size_of::<T>()) >> 20
        ))
    })?;
    out.resize(geo.total, T::default());

    let strip_samples = geo.rows_per_strip * geo.row_samples;
    for (i, (&offset, &count)) in layout.offsets.iter().zip(&layout.byte_counts).enumerate() {
        let plane = i / geo.strips_per_plane;
        let strip = i % geo.strips_per_plane;
        let start = plane * geo.plane_samples + strip * strip_samples;
        // The last strip of a plane may be shorter; its padding rows (if
        // any were encoded) are not decoded, as in libtiff.
        let end = (start + strip_samples).min((plane + 1) * geo.plane_samples);
        let dst = &mut out[start..end];

        // A strip that runs past the end of the file gets what is there.
        let from = usize::try_from(offset)
            .unwrap_or(usize::MAX)
            .min(file.len());
        let to = from
            .saturating_add(usize::try_from(count).unwrap_or(usize::MAX))
            .min(file.len());
        let src = &file[from..to];

        if !inflate(src, bytemuck::cast_slice_mut(dst)) {
            return Ok(None);
        }

        fix_rows(
            dst,
            geo.row_samples,
            geo.lookback,
            layout.big_endian,
            layout.horizontal_predictor,
        );
    }
    Ok(Some(out))
}

/// Convert stored byte order to native and undo horizontal differencing,
/// row by row. The predictor works on sample values, so the byte order is
/// fixed first (TIFF 6.0, section 14; as libtiff does).
fn fix_rows<T: Sample>(
    strip: &mut [T],
    row_samples: usize,
    lookback: usize,
    big_endian: bool,
    predictor: bool,
) {
    let native = big_endian == cfg!(target_endian = "big");
    if !predictor {
        if size_of::<T>() > 1 && !native {
            for s in strip.iter_mut() {
                *s = s.to_native(big_endian);
            }
        }
        return;
    }
    // Monomorphized for the common lookbacks so each loop keeps its running
    // sums in registers.
    match lookback {
        1 => undo_predictor::<T, 1>(strip, row_samples, big_endian),
        2 => undo_predictor::<T, 2>(strip, row_samples, big_endian),
        3 => undo_predictor::<T, 3>(strip, row_samples, big_endian),
        _ => undo_predictor::<T, 4>(strip, row_samples, big_endian), // check(): 1..=4
    }
}

#[inline(always)]
fn undo_predictor<T: Sample, const N: usize>(
    strip: &mut [T],
    row_samples: usize,
    big_endian: bool,
) {
    for row in strip.chunks_exact_mut(row_samples) {
        let mut acc = [T::default(); N];
        for px in row.as_chunks_mut::<N>().0 {
            for c in 0..N {
                acc[c] = acc[c].wrapping_add(px[c].to_native(big_endian));
                px[c] = acc[c];
            }
        }
    }
}

/// Inflate one zlib stream (TIFF compression 8 and 32946) to fill `dst`.
/// The Adler-32 checksum is verified when the stream ends with the strip
/// and its trailer lies within the strip's byte count; data past what the
/// strip needs (encoded padding rows) is ignored unverified, as in libtiff. `false`: damaged, too short, or not accepted
/// by fdeflate.
fn inflate(src: &[u8], dst: &mut [u8]) -> bool {
    let mut d = fdeflate::Decompressor::new();
    let (mut read, mut written) = (0, 0);
    while !d.is_done() {
        match d.read(&src[read..], dst, written, true) {
            Ok((0, 0)) => break,
            Ok((r, w)) => (read, written) = (read + r, written + w),
            Err(_) => return false,
        }
    }
    written == dst.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout(bits: u8, spp: usize, predictor: bool, big_endian: bool) -> StripLayout {
        StripLayout {
            width: 3,
            height: 2,
            samples_per_pixel: spp,
            bits,
            planar: false,
            big_endian,
            horizontal_predictor: predictor,
            rows_per_strip: 1,
            offsets: vec![0, 0],
            byte_counts: vec![0, 0],
        }
    }

    #[test]
    fn predictor_runs_per_row_and_channel_after_byte_order() {
        // Two rows of 3 RGB16 pixels, big-endian, differenced per channel.
        let rows: [[u16; 9]; 2] = [
            [100, 200, 300, 1, 2, 3, 65535, 0, 1],
            [7, 8, 9, 0, 0, 0, 1, 1, 1],
        ];
        let mut strip: Vec<u16> = rows.iter().flatten().map(|v| v.to_be()).collect();
        fix_rows(&mut strip, 9, 3, true, true);
        assert_eq!(
            strip,
            [
                100, 200, 300, 101, 202, 303, 100, 202, 304, //
                7, 8, 9, 7, 8, 9, 8, 9, 10
            ]
        );
    }

    #[test]
    fn inconsistent_tables_are_left_to_the_tiff_crate() {
        let mut l = layout(16, 3, true, false);
        assert!(l.check().is_some());
        l.offsets.pop();
        assert!(l.check().is_none());
        let mut l = layout(16, 3, true, false);
        l.rows_per_strip = 0;
        assert!(l.check().is_none());
        assert!(layout(12, 3, true, false).check().is_none());
        assert!(layout(16, 5, true, false).check().is_none());
    }

    fn zlib(data: &[u8]) -> Vec<u8> {
        use std::io::Write as _;
        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        z.write_all(data).unwrap();
        z.finish().unwrap()
    }

    #[test]
    fn short_or_damaged_strips_are_rejected() {
        let mut out = [0u8; 16];
        assert!(!inflate(&[], &mut out));
        assert!(!inflate(&[0x78, 0x9c, 0xff, 0xff], &mut out));
        // A valid stream that is too short for the strip.
        assert!(!inflate(&zlib(&[7; 15]), &mut out));
        // Too long is fine: the strip takes what it needs.
        assert!(inflate(&zlib(&[7; 40]), &mut out));
        assert_eq!(out, [7; 16]);
    }

    #[test]
    fn checksum_is_verified_when_the_stream_fills_the_strip_exactly() {
        // Noise from a 16-letter alphabet: Huffman-coded, not stored.
        let mut x = 1u32;
        let data: Vec<u8> = (0..200_000)
            .map(|_| {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (x >> 28) as u8
            })
            .collect();
        let mut out = vec![0u8; data.len()];
        let mut good = zlib(&data);
        assert!(inflate(&good, &mut out));
        assert_eq!(out, data);
        *good.last_mut().unwrap() ^= 1;
        assert!(!inflate(&good, &mut out));
    }

    use proptest::prelude::*;
    proptest! {
        #[test]
        fn never_panics_on_arbitrary_strip_data(
            data in prop::collection::vec(any::<u8>(), 0..512),
            bits16 in any::<bool>(),
            predictor in any::<bool>(),
            big_endian in any::<bool>(),
            rows_per_strip in 1u32..6,
            cut in 0usize..600,
        ) {
            let mut l = layout(if bits16 { 16 } else { 8 }, 3, predictor, big_endian);
            l.width = 5;
            l.height = 5;
            l.rows_per_strip = rows_per_strip;
            let n = 5usize.div_ceil(rows_per_strip as usize);
            // Strips overlapping each other and the end of the data.
            l.offsets = (0..n as u64).map(|i| i * 7).collect();
            l.byte_counts = vec![cut as u64; n];
            let _ = decode(&data, &l);
        }
    }
}
