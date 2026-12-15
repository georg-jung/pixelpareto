//! Deterministic synthetic test images and TIFF writers.
//!
//! Used by tests, `pixelpareto gen-fixture` and benchmarks, so that large
//! fixtures (24 MP and up) are generated on demand instead of committed, and
//! no personal photographs are ever needed.

use std::io::Cursor;

use crate::decode::Samples;

/// An image to write or encode.
#[derive(Debug, Clone, PartialEq)]
pub struct SynthImage {
    pub width: u32,
    pub height: u32,
    /// 1 or 3.
    pub channels: u8,
    pub samples: Samples,
}

/// Small, fast, deterministic PRNG (xorshift64*).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
}

fn hash2(x: i64, y: i64, seed: u64) -> f64 {
    let mut h = (x as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ (y as u64).wrapping_mul(0xC2B2_AE3D_27D4_EB4F)
        ^ seed.wrapping_mul(0x1656_67B1_9E37_79F9);
    h ^= h >> 31;
    h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    h ^= h >> 29;
    (h >> 11) as f64 / (1u64 << 53) as f64
}

/// Smooth value noise in [0, 1].
fn value_noise(x: f64, y: f64, seed: u64) -> f64 {
    let (xi, yi) = (x.floor() as i64, y.floor() as i64);
    let (xf, yf) = (x - xi as f64, y - yi as f64);
    let s = |t: f64| t * t * (3.0 - 2.0 * t);
    let (u, v) = (s(xf), s(yf));
    let a = hash2(xi, yi, seed);
    let b = hash2(xi + 1, yi, seed);
    let c = hash2(xi, yi + 1, seed);
    let d = hash2(xi + 1, yi + 1, seed);
    a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

/// Fractal noise in roughly [0, 1].
fn fbm(x: f64, y: f64, octaves: u32, seed: u64) -> f64 {
    fbm_with(x, y, octaves, seed, 0.5)
}

/// Fractal noise with a given amplitude ratio per octave. Natural images
/// have roughly a 1/f amplitude spectrum, i.e. much more fine detail than
/// the classic 0.5 persistence produces; ~0.7 is closer for textured scenes.
fn fbm_with(x: f64, y: f64, octaves: u32, seed: u64, persistence: f64) -> f64 {
    let (mut sum, mut amp, mut freq, mut norm) = (0.0, 0.5, 1.0, 0.0);
    for o in 0..octaves {
        sum += amp * value_noise(x * freq, y * freq, seed.wrapping_add(u64::from(o)));
        norm += amp;
        amp *= persistence;
        freq *= 2.0;
    }
    sum / norm
}

/// A photo-like 16-bit sRGB image: smooth sky gradient (banding-sensitive),
/// fractal terrain and foliage texture (detail), skin-tone ramp, saturated
/// color patches with hard edges (chroma-subsampling sensitive), thin lines,
/// sensor-like noise and a vignette. Scale-aware: features have the same
/// relative size at any resolution.
pub fn photo_like(width: u32, height: u32, seed: u64) -> SynthImage {
    let (w, h) = (width as usize, height as usize);
    let mut out = Vec::with_capacity(w * h * 3);
    let mut rng = Rng(seed | 1);
    let scale = width.max(height) as f64 / 6000.0;
    let horizon = 0.42;
    for y in 0..h {
        let fy = y as f64 / h as f64;
        for x in 0..w {
            let fx = x as f64 / w as f64;
            let (px, py) = (x as f64 / scale, y as f64 / scale);
            let ridge = horizon + 0.08 * (fbm(px / 900.0, 0.0, 4, seed) - 0.5);
            let mut rgb = if fy < ridge {
                // Sky: very smooth gradient plus faint large-scale clouds.
                let t = fy / ridge;
                let cloud = (fbm(px / 1400.0, py / 500.0, 5, seed ^ 7) - 0.45).max(0.0) * 0.5;
                [
                    0.30 + 0.35 * t + cloud,
                    0.48 + 0.30 * t + cloud,
                    0.82 + 0.08 * t + cloud,
                ]
            } else {
                // Terrain: 1/f-like detail from large forms down to single
                // pixels (as in natural images), with slowly varying hue.
                let n = fbm_with(px / 400.0, py / 400.0, 9, seed ^ 13, 0.72);
                let leaf = fbm(px / 40.0, py / 40.0, 5, seed ^ 17);
                let hue = fbm(px / 150.0, py / 150.0, 3, seed ^ 19);
                // Busy regions (foliage, gravel) next to calm ones, with
                // strong pixel-scale contrast like real textures.
                let busy =
                    ((fbm(px / 700.0, py / 700.0, 3, seed ^ 29) - 0.35) * 4.0).clamp(0.0, 1.0);
                let fine = fbm_with(px / 3.0, py / 3.0, 3, seed ^ 23, 0.8);
                let g = 0.12 + 0.30 * n + 0.22 * (leaf - 0.5) + 0.30 * busy * (fine - 0.5);
                [g * (0.65 + 0.35 * hue), g, g * (0.35 + 0.25 * (1.0 - hue))]
            };
            // Saturated patches with hard edges (lower right).
            if fx > 0.70 && fx < 0.95 && fy > 0.62 && fy < 0.90 {
                let col = ((fx - 0.70) / 0.0625) as usize;
                let row = ((fy - 0.62) / 0.07) as usize;
                const PATCHES: [[f64; 3]; 8] = [
                    [0.85, 0.10, 0.12],
                    [0.10, 0.65, 0.20],
                    [0.10, 0.20, 0.80],
                    [0.95, 0.80, 0.10],
                    [0.70, 0.15, 0.70],
                    [0.05, 0.70, 0.75],
                    [0.95, 0.45, 0.05],
                    [0.40, 0.20, 0.10],
                ];
                rgb = PATCHES[(col + row * 3) % PATCHES.len()];
            }
            // Skin-tone ramp (lower left): smooth, important hues.
            if fx > 0.05 && fx < 0.30 && fy > 0.62 && fy < 0.90 {
                let t = (fx - 0.05) / 0.25;
                rgb = [0.45 + 0.45 * t, 0.30 + 0.38 * t, 0.22 + 0.33 * t];
            }
            // Thin dark lines (wires): single-pixel structures.
            let line_y = (0.55 + 0.04 * fx) * h as f64;
            if (y as f64 - line_y).abs() < 0.8 * scale.max(1.0) {
                rgb = [0.08, 0.08, 0.09];
            }
            let dx = fx - 0.5;
            let dy = fy - 0.5;
            let vignette = 1.0 - 0.35 * (dx * dx + dy * dy);
            // Low-ISO sensor noise: mostly luminance, a little chroma.
            let luma_noise = (rng.unit() - 0.5) * 0.008;
            for c in rgb.iter_mut() {
                let noise = luma_noise + (rng.unit() - 0.5) * 0.003;
                let v = (*c * vignette + noise).clamp(0.0, 1.0);
                out.push((v * 65535.0).round() as u16);
            }
        }
    }
    SynthImage {
        width,
        height,
        channels: 3,
        samples: Samples::U16(out),
    }
}

/// Smooth 16-bit ramps that 8-bit quantization would visibly band.
pub fn gradient16(width: u32, height: u32) -> SynthImage {
    let (w, h) = (width as usize, height as usize);
    let mut out = Vec::with_capacity(w * h * 3);
    for y in 0..h {
        for x in 0..w {
            let fx = x as f64 / (w.max(2) - 1) as f64;
            let fy = y as f64 / (h.max(2) - 1) as f64;
            // A narrow dark range stretched over the full width: 8-bit has
            // only ~20 levels here, 16-bit ~5000.
            let base = 0.10 + 0.08 * fx;
            out.extend(
                [base + 0.02 * fy, base, base + 0.04 * (1.0 - fy)]
                    .map(|v| (v * 65535.0).round() as u16),
            );
        }
    }
    SynthImage {
        width,
        height,
        channels: 3,
        samples: Samples::U16(out),
    }
}

impl SynthImage {
    /// Reduce to 8 bits per sample (rounded).
    pub fn to_8bit(&self) -> SynthImage {
        let samples = match &self.samples {
            Samples::U8(v) => Samples::U8(v.clone()),
            Samples::U16(v) => Samples::U8(
                v.iter()
                    .map(|&s| ((u32::from(s) * 255 + 32767) / 65535) as u8)
                    .collect(),
            ),
        };
        SynthImage { samples, ..*self }
    }

    /// Convert to single-channel luma (Rec.709 weights on code values).
    pub fn to_gray(&self) -> SynthImage {
        let samples = match &self.samples {
            Samples::U8(v) => Samples::U8(
                v.as_chunks::<3>()
                    .0
                    .iter()
                    .map(|p| {
                        (0.2126 * f64::from(p[0])
                            + 0.7152 * f64::from(p[1])
                            + 0.0722 * f64::from(p[2]))
                        .round() as u8
                    })
                    .collect(),
            ),
            Samples::U16(v) => Samples::U16(
                v.as_chunks::<3>()
                    .0
                    .iter()
                    .map(|p| {
                        (0.2126 * f64::from(p[0])
                            + 0.7152 * f64::from(p[1])
                            + 0.0722 * f64::from(p[2]))
                        .round() as u16
                    })
                    .collect(),
            ),
        };
        SynthImage {
            channels: 1,
            samples,
            ..*self
        }
    }
}

/// TIFF writing options.
#[derive(Debug, Clone, Default)]
pub struct TiffOptions {
    pub compression: TiffCompression,
    /// Horizontal differencing predictor (Lightroom-style ZIP/LZW).
    pub predictor: bool,
    pub icc: Option<Vec<u8>>,
    pub xmp: Option<Vec<u8>>,
    /// EXIF orientation tag (1–8) in IFD0.
    pub orientation: Option<u16>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TiffCompression {
    #[default]
    None,
    Lzw,
    Deflate,
    PackBits,
}

/// Encode with the `tiff` crate (little-endian, strips).
pub fn encode_tiff(img: &SynthImage, opts: &TiffOptions) -> Result<Vec<u8>, tiff::TiffError> {
    use tiff::encoder::{Compression, DeflateLevel, Predictor, TiffEncoder, colortype};
    use tiff::tags::Tag;
    let mut buf = Cursor::new(Vec::new());
    let mut enc = TiffEncoder::new(&mut buf)?
        .with_compression(match opts.compression {
            TiffCompression::None => Compression::Uncompressed,
            TiffCompression::Lzw => Compression::Lzw,
            TiffCompression::Deflate => Compression::Deflate(DeflateLevel::Balanced),
            TiffCompression::PackBits => Compression::Packbits,
        })
        .with_predictor(if opts.predictor {
            Predictor::Horizontal
        } else {
            Predictor::None
        });

    macro_rules! write {
        ($ct:ty, $data:expr) => {{
            let mut image = enc.new_image::<$ct>(img.width, img.height)?;
            if let Some(icc) = &opts.icc {
                image.encoder().write_tag(Tag::IccProfile, &icc[..])?;
            }
            if let Some(xmp) = &opts.xmp {
                image.encoder().write_tag(Tag::Unknown(700), &xmp[..])?;
            }
            if let Some(o) = opts.orientation {
                image.encoder().write_tag(Tag::Orientation, o)?;
            }
            image.write_data($data)?;
        }};
    }
    match (&img.samples, img.channels) {
        (Samples::U16(v), 3) => write!(colortype::RGB16, v),
        (Samples::U8(v), 3) => write!(colortype::RGB8, v),
        (Samples::U16(v), 1) => write!(colortype::Gray16, v),
        (Samples::U8(v), 1) => write!(colortype::Gray8, v),
        _ => {
            return Err(tiff::TiffError::UsageError(
                tiff::UsageError::InvalidChunkIndex(0),
            ));
        }
    }
    Ok(buf.into_inner())
}

/// Options for [`encode_tiff_raw_with`].
#[derive(Debug, Clone, Copy, Default)]
pub struct RawTiff {
    pub big_endian: bool,
    pub orientation: Option<u16>,
    /// Overrides PhotometricInterpretation (default: 1 for 1–2 samples, else 2).
    pub photometric: Option<u16>,
    /// ExtraSamples value for the last sample, if any.
    pub extra_samples: Option<u16>,
}

/// A minimal, independent uncompressed TIFF writer (single strip, chunky)
/// supporting both byte orders. Independent of the `tiff` crate, so decoding
/// tests are not a round trip through one library.
pub fn encode_tiff_raw(img: &SynthImage, big_endian: bool, orientation: Option<u16>) -> Vec<u8> {
    encode_tiff_raw_with(
        img,
        &RawTiff {
            big_endian,
            orientation,
            ..Default::default()
        },
    )
}

/// [`encode_tiff_raw`] with explicit photometric/extra-sample tags.
/// `img.channels` is the number of stored samples per pixel (may include alpha).
pub fn encode_tiff_raw_with(img: &SynthImage, o: &RawTiff) -> Vec<u8> {
    let big_endian = o.big_endian;
    let bits: u16 = match img.samples {
        Samples::U8(_) => 8,
        Samples::U16(_) => 16,
    };
    let c = u16::from(img.channels);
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
    let short = |v: u16| {
        let b = u16b(v);
        [b[0], b[1], 0, 0]
    };

    let mut pixel_bytes = Vec::new();
    match &img.samples {
        Samples::U8(v) => pixel_bytes.extend_from_slice(v),
        Samples::U16(v) => v.iter().for_each(|&s| pixel_bytes.extend(u16b(s))),
    }
    let photometric = o.photometric.unwrap_or(if c <= 2 { 1 } else { 2 });

    // Layout: header(8) | bits array(2*c, if c>2) | IFD | pixels
    let bits_offset = 8u32;
    let bits_inline = c <= 2;
    let n_entries = 10 + u16::from(o.orientation.is_some()) + u16::from(o.extra_samples.is_some());
    let ifd_offset = bits_offset + if bits_inline { 0 } else { 2 * u32::from(c) };
    let pixels_offset = ifd_offset + 2 + 12 * u32::from(n_entries) + 4;
    let bits_value = if bits_inline {
        let b = u16b(bits);
        if c == 2 {
            [b[0], b[1], b[0], b[1]]
        } else {
            [b[0], b[1], 0, 0]
        }
    } else {
        u32b(bits_offset)
    };
    let mut entries: Vec<(u16, u16, u32, [u8; 4])> = vec![
        (256, 4, 1, u32b(img.width)),
        (257, 4, 1, u32b(img.height)),
        (258, 3, u32::from(c), bits_value),
        (259, 3, 1, short(1)),
        (262, 3, 1, short(photometric)),
        (273, 4, 1, u32b(pixels_offset)),
    ];
    if let Some(or) = o.orientation {
        entries.push((274, 3, 1, short(or)));
    }
    entries.extend([
        (277, 3, 1, short(c)),
        (278, 4, 1, u32b(img.height)),
        (279, 4, 1, u32b(pixel_bytes.len() as u32)),
        (284, 3, 1, short(1)),
    ]);
    if let Some(x) = o.extra_samples {
        entries.push((338, 3, 1, short(x)));
    }
    debug_assert_eq!(entries.len(), usize::from(n_entries));

    let mut out = Vec::with_capacity(pixels_offset as usize + pixel_bytes.len());
    out.extend_from_slice(if big_endian { b"MM\0*" } else { b"II*\0" });
    out.extend(u32b(ifd_offset));
    if !bits_inline {
        (0..c).for_each(|_| out.extend(u16b(bits)));
    }
    out.extend(u16b(n_entries));
    for (tag, ty, count, value) in entries {
        out.extend(u16b(tag));
        out.extend(u16b(ty));
        out.extend(u32b(count));
        out.extend(value);
    }
    out.extend(u32b(0));
    debug_assert_eq!(out.len() as u32, pixels_offset);
    out.extend(pixel_bytes);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn photo_like_is_deterministic_and_uses_16_bits() {
        let a = photo_like(64, 48, 1);
        let b = photo_like(64, 48, 1);
        assert_eq!(a, b);
        assert_ne!(a, photo_like(64, 48, 2));
        let Samples::U16(v) = &a.samples else {
            panic!()
        };
        assert_eq!(v.len(), 64 * 48 * 3);
        // Not just 8-bit values scaled by 257.
        assert!(v.iter().any(|s| s % 257 != 0));
    }

    #[test]
    fn raw_and_crate_tiffs_decode_identically() {
        let img = photo_like(37, 23, 5); // odd dimensions on purpose
        for be in [false, true] {
            let raw = encode_tiff_raw(&img, be, None);
            let d = crate::decode::decode(&raw).unwrap();
            assert_eq!(d.samples, img.samples, "big_endian={be}");
        }
        let lib = encode_tiff(&img, &TiffOptions::default()).unwrap();
        assert_eq!(crate::decode::decode(&lib).unwrap().samples, img.samples);
    }
}
