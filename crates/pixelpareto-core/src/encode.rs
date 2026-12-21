//! JPEG encoding with zenjpeg.
//!
//! Settings map onto zenjpeg as follows (verified to change the output in
//! tests/pipeline.rs `every_encoder_setting_changes_the_output`):
//!
//! | PixelPareto            | zenjpeg                                              |
//! |------------------------|------------------------------------------------------|
//! | quality                | `Quality::ApproxJpegli(q)` (perceptual distance)     |
//! | effort fast            | `OptimizationPreset::ZenProgressive` (AQ, no trellis) |
//! | effort balanced        | `OptimizationPreset::HybridProgressive` (AQ + trellis; zenjpeg default) |
//! | progressive search     | `ProgressiveScanMode::ProgressiveSearch`             |
//! | progressive standard   | `ProgressiveScanMode::Progressive`                   |
//! | sequential             | `ProgressiveScanMode::Baseline`                      |
//! | adaptive quantization  | `aq_enabled` (research setting, not in the UI; <0.1 % effect at balanced effort, and none where zenjpeg's older trellis runs, see [`trellis`]) |
//! | chroma                 | `ChromaSubsampling::{None, HalfHorizontal, Quarter}` |
//!
//! Huffman tables are always optimized (zenjpeg forces this for progressive
//! output and it is strictly better for sequential output too).

use zenjpeg::encoder::{
    ChromaSubsampling, EncoderConfig, OptimizationPreset, PixelLayout, ProgressiveScanMode,
    Unstoppable, YCbCrPlanes,
};

use crate::color::{carrier_lut8, carrier_lut16};
use crate::decode::Samples;
use crate::settings::{Chroma, Effort, Progressive, Settings};
use crate::{Error, Result};

/// Rows converted and pushed per step. Bounds the f32 staging buffers to
/// `64 × width × 12` bytes (4.6 MB at 6000 px).
const BAND_ROWS: usize = 64;

/// Pixels ready to encode: upright code values.
pub struct EncodeInput<'a> {
    pub width: u32,
    pub height: u32,
    /// 1 or 3.
    pub channels: u8,
    pub samples: &'a Samples,
}

/// The settings actually used for one encode.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncodeParams {
    pub quality: f32,
    /// Resolved (never `Auto`); `None` for grayscale.
    pub chroma: Option<Chroma>,
    pub progressive: Progressive,
    pub effort: Effort,
    pub adaptive_quantization: bool,
}

impl EncodeParams {
    pub fn from_settings(settings: &Settings, grayscale: bool) -> Self {
        Self {
            quality: settings.quality,
            chroma: (!grayscale).then(|| settings.chroma.resolve(settings.quality)),
            progressive: settings.progressive,
            effort: settings.effort,
            adaptive_quantization: settings.adaptive_quantization,
        }
    }

    pub fn config(&self) -> EncoderConfig {
        let base = match self.chroma {
            None => EncoderConfig::grayscale(self.quality),
            Some(c) => EncoderConfig::ycbcr(
                self.quality,
                match c {
                    Chroma::S444 | Chroma::Auto => ChromaSubsampling::None,
                    Chroma::S422 => ChromaSubsampling::HalfHorizontal,
                    Chroma::S420 => ChromaSubsampling::Quarter,
                },
            ),
        };
        let preset = match self.effort {
            Effort::Fast => OptimizationPreset::ZenProgressive,
            Effort::Balanced => OptimizationPreset::HybridProgressive,
        };
        // The preset sets a scan mode too; ours is applied after it and wins.
        base.optimization(preset)
            .progressive(match self.progressive {
                Progressive::Search => ProgressiveScanMode::ProgressiveSearch,
                Progressive::Standard => ProgressiveScanMode::Progressive,
                Progressive::Sequential => ProgressiveScanMode::Baseline,
            })
            .aq_enabled(self.adaptive_quantization)
    }
}

/// Which trellis optimization zenjpeg runs for an encode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Trellis {
    /// Fast effort: no trellis.
    None,
    /// zenjpeg's rate-distortion trellis (uses adaptive quantization).
    Rdo,
    /// zenjpeg's older single-pass trellis, used when the retained raw DCT
    /// would exceed 128 MiB (above ≈22 MP at 4:4:4, ≈44 MP at 4:2:0).
    /// Adaptive quantization has no effect on this path.
    Legacy,
}

/// zenjpeg 0.9.0's `MAX_RDO_RAW_DCT_BYTES`: raw DCT kept for the RDO trellis.
const MAX_RDO_RAW_DCT_BYTES: u64 = 128 * 1024 * 1024;

/// The trellis zenjpeg 0.9.0 will use for an image of `width × height`
/// encoded with `params` (mirrors its `streaming.rs` decision: 128 bytes of
/// raw DCT per luma and chroma block, compared with the cap). Verified at
/// the boundary by tests/encoder_paths.rs; re-check after a zenjpeg update.
pub fn trellis(width: u32, height: u32, params: &EncodeParams) -> Trellis {
    if params.effort == Effort::Fast {
        return Trellis::None;
    }
    let (w, h) = (u64::from(width), u64::from(height));
    let luma = w.div_ceil(8) * h.div_ceil(8);
    let chroma = match params.chroma {
        None => 0,
        Some(Chroma::S444 | Chroma::Auto) => luma,
        Some(Chroma::S422) => w.div_ceil(16) * h.div_ceil(8),
        Some(Chroma::S420) => w.div_ceil(16) * h.div_ceil(16),
    };
    if (luma + 2 * chroma) * 128 <= MAX_RDO_RAW_DCT_BYTES {
        Trellis::Rdo
    } else {
        Trellis::Legacy
    }
}

fn enc_err(e: impl std::fmt::Display) -> Error {
    let msg = e.to_string();
    if msg.to_ascii_lowercase().contains("alloc") {
        Error::OutOfMemory(msg)
    } else {
        Error::Encoder(msg)
    }
}

/// Encode to a bare JPEG stream (no metadata segments).
///
/// `progress` receives the fraction of rows handed to the encoder (0–1);
/// entropy coding after the last row is not reported.
pub fn encode(
    input: &EncodeInput<'_>,
    params: &EncodeParams,
    progress: &mut dyn FnMut(f32),
) -> Result<Vec<u8>> {
    push_all(input, params, progress)?.finish()
}

/// Like [`encode`], but takes ownership of the samples and frees them before
/// the encoder's final pass (entropy coding of all buffered coefficients),
/// which is where peak memory occurs: saves the size of the decoded image
/// (144 MB for 24 MP 16-bit RGB) at the peak.
pub fn encode_owned(
    width: u32,
    height: u32,
    channels: u8,
    samples: Samples,
    params: &EncodeParams,
    progress: &mut dyn FnMut(f32),
) -> Result<Vec<u8>> {
    let pending = push_all(
        &EncodeInput {
            width,
            height,
            channels,
            samples: &samples,
        },
        params,
        progress,
    )?;
    drop(samples);
    pending.finish()
}

/// An encoder that has received every row.
enum Pending {
    Bytes(zenjpeg::encoder::BytesEncoder),
    Planar(zenjpeg::encoder::YCbCrPlanarEncoder),
}

impl Pending {
    fn finish(self) -> Result<Vec<u8>> {
        match self {
            Pending::Bytes(e) => e.finish().map_err(enc_err),
            Pending::Planar(e) => e.finish().map_err(enc_err),
        }
    }
}

fn push_all(
    input: &EncodeInput<'_>,
    params: &EncodeParams,
    progress: &mut dyn FnMut(f32),
) -> Result<Pending> {
    let (w, h, c) = (
        input.width as usize,
        input.height as usize,
        input.channels as usize,
    );
    if input.samples.len() != w * h * c || !(c == 1 || c == 3) {
        return Err(Error::Encoder(
            "pixel buffer does not match the image size".into(),
        ));
    }
    if (c == 1) != params.chroma.is_none() {
        return Err(Error::Encoder(
            "grayscale settings for a color image (or vice versa)".into(),
        ));
    }
    if c == 3 {
        return push_ycbcr(input, params, progress);
    }

    // Grayscale: zenjpeg has no planar gray input, so use the exact-EOTF
    // carrier into its linear f32 layout (see color.rs).
    let mut encoder = params
        .config()
        .encode_from_bytes(input.width, input.height, PixelLayout::GrayF32Linear)
        .map_err(enc_err)?;
    let mut band: Vec<f32> = Vec::new();
    band.try_reserve_exact(BAND_ROWS * w)
        .map_err(|_| Error::OutOfMemory("encoder staging buffer".into()))?;
    let mut y = 0;
    while y < h {
        let rows = BAND_ROWS.min(h - y);
        let range = y * w..(y + rows) * w;
        band.clear();
        match input.samples {
            Samples::U16(v) => {
                let lut = carrier_lut16();
                band.extend(v[range].iter().map(|&s| lut[usize::from(s)]));
            }
            Samples::U8(v) => {
                let lut = carrier_lut8();
                band.extend(v[range].iter().map(|&s| lut[usize::from(s)]));
            }
        }
        encoder
            .push_packed(bytemuck::cast_slice(&band), Unstoppable)
            .map_err(enc_err)?;
        y += rows;
        progress(y as f32 / h as f32);
    }
    Ok(Pending::Bytes(encoder))
}

// JPEG (JFIF / BT.601 full-range) RGB → YCbCr on 0–255 code values.
const KR: f32 = 0.299;
const KG: f32 = 0.587;
const KB: f32 = 0.114;

/// RGB: convert stored code values to planar f32 YCbCr ourselves and feed
/// zenjpeg's planar encoder. JPEG's YCbCr transform is defined on code
/// values, so this is exact for every RGB color space, needs no transfer
/// function at all, and skips zenjpeg's scalar (on wasm32) RGB→YCbCr path.
///
/// zenjpeg 0.9 expects all three planes *centered*: Y in −128..127 and
/// Cb/Cr in −128..127 (its docs say Y 0..255, which produces garbage).
/// Verified equivalent to the RGB path on real photos: bytes within 0.01 %,
/// SSIMULACRA2 within 0.03 (docs/decisions.md #2).
fn push_ycbcr(
    input: &EncodeInput<'_>,
    params: &EncodeParams,
    progress: &mut dyn FnMut(f32),
) -> Result<Pending> {
    let (w, h) = (input.width as usize, input.height as usize);
    let mut encoder = params
        .config()
        .encode_from_ycbcr_planar(input.width, input.height)
        .map_err(enc_err)?;
    let n = BAND_ROWS * w;
    let mut planes: [Vec<f32>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for p in &mut planes {
        p.try_reserve_exact(n)
            .map_err(|_| Error::OutOfMemory("encoder staging buffer".into()))?;
        p.resize(n, 0.0);
    }
    let mut y = 0;
    while y < h {
        let rows = BAND_ROWS.min(h - y);
        let range = y * w * 3..(y + rows) * w * 3;
        match input.samples {
            Samples::U16(v) => to_ycbcr(&v[range], 255.0 / 65535.0, &mut planes),
            Samples::U8(v) => to_ycbcr(&v[range], 1.0, &mut planes),
        }
        encoder
            .push(
                &YCbCrPlanes {
                    y: &planes[0],
                    y_stride: w,
                    cb: &planes[1],
                    cb_stride: w,
                    cr: &planes[2],
                    cr_stride: w,
                },
                rows,
                Unstoppable,
            )
            .map_err(enc_err)?;
        y += rows;
        progress(y as f32 / h as f32);
    }
    Ok(Pending::Planar(encoder))
}

/// Centered YCbCr of interleaved RGB, into the starts of the planes.
///
/// Loops over short chunks of separate channels, because that vectorizes and
/// one loop from interleaved to planar does not.
fn to_ycbcr<T: Copy + Into<f32>>(rgb: &[T], scale: f32, planes: &mut [Vec<f32>; 3]) {
    const N: usize = 64;
    let [py, pcb, pcr] = planes;
    let out = py
        .chunks_mut(N)
        .zip(pcb.chunks_mut(N))
        .zip(pcr.chunks_mut(N));
    let (mut r, mut g, mut b) = ([0f32; N], [0f32; N], [0f32; N]);
    for (px, ((py, pcb), pcr)) in rgb.chunks(3 * N).zip(out) {
        let px = px.as_chunks::<3>().0;
        for (((p, r), g), b) in px.iter().zip(&mut r).zip(&mut g).zip(&mut b) {
            *r = p[0].into() * scale;
            *g = p[1].into() * scale;
            *b = p[2].into() * scale;
        }
        let n = px.len();
        let (py, pcb, pcr) = (&mut py[..n], &mut pcb[..n], &mut pcr[..n]);
        let (r, g, b) = (&r[..n], &g[..n], &b[..n]);
        for i in 0..n {
            let luma = KR * r[i] + KG * g[i] + KB * b[i];
            py[i] = luma - 128.0;
            pcb[i] = (b[i] - luma) * (0.5 / (1.0 - KB));
            pcr[i] = (r[i] - luma) * (0.5 / (1.0 - KR));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunked_ycbcr_matches_the_per_pixel_formula() {
        let scale = 255.0 / 65535.0;
        for n in [1, 2, 63, 64, 65, 200] {
            let rgb: Vec<u16> = (0..n * 3).map(|i| (i * 40_503 % 65_536) as u16).collect();
            // Longer than the input, like the last band of an image.
            let mut planes = [(); 3].map(|()| vec![-1.0f32; n + 70]);
            to_ycbcr(&rgb, scale, &mut planes);
            for (i, p) in rgb.as_chunks::<3>().0.iter().enumerate() {
                let [r, g, b] = p.map(|c| f32::from(c) * scale);
                let luma = KR * r + KG * g + KB * b;
                let expected = [
                    luma - 128.0,
                    (b - luma) * (0.5 / (1.0 - KB)),
                    (r - luma) * (0.5 / (1.0 - KR)),
                ];
                for (plane, e) in planes.iter().zip(expected) {
                    assert_eq!(plane[i].to_bits(), e.to_bits(), "pixel {i} of {n}");
                }
            }
            assert!(planes.iter().all(|p| p[n..].iter().all(|&v| v == -1.0)));
        }
    }
}
