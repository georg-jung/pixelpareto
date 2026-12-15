//! JPEG encoding with zenjpeg.
//!
//! Settings map onto zenjpeg as follows (verified to change the output in
//! tests/encoder_settings.rs):
//!
//! | PixelPareto            | zenjpeg                                              |
//! |------------------------|------------------------------------------------------|
//! | quality                | `Quality::ApproxJpegli(q)` (perceptual distance)     |
//! | effort fast            | `OptimizationPreset::ZenProgressive` (AQ, no trellis) |
//! | effort balanced        | `OptimizationPreset::HybridProgressive` (AQ + empirical trellis; zenjpeg default) |
//! | effort max             | `OptimizationPreset::HybridMaxCompression` (perceptual multi-pass trellis) |
//! | progressive search     | `ProgressiveScanMode::ProgressiveSearch`             |
//! | progressive standard   | `ProgressiveScanMode::Progressive`                   |
//! | sequential             | `ProgressiveScanMode::Baseline`                      |
//! | adaptive quantization  | `aq_enabled`                                         |
//! | chroma                 | `ChromaSubsampling::{None, HalfHorizontal, Quarter}` |
//!
//! Huffman tables are always optimized (zenjpeg forces this for progressive
//! output and it is strictly better for sequential output too).

use zenjpeg::encoder::{
    ChromaSubsampling, EncoderConfig, OptimizationPreset, PixelLayout, ProgressiveScanMode,
    Unstoppable,
};

use crate::color::{carrier_lut8, carrier_lut16};
use crate::decode::Samples;
use crate::settings::{Chroma, Effort, Progressive, Settings};
use crate::{Error, Result};

/// Rows converted and pushed per step. Bounds the f32 staging buffer to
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
            Effort::Max => OptimizationPreset::HybridMaxCompression,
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
    let layout = if c == 1 {
        PixelLayout::GrayF32Linear
    } else {
        PixelLayout::RgbF32Linear
    };
    let mut encoder = params
        .config()
        .encode_from_bytes(input.width, input.height, layout)
        .map_err(enc_err)?;

    let row_samples = w * c;
    let mut band: Vec<u8> = Vec::new();
    band.try_reserve_exact(BAND_ROWS * row_samples * 4)
        .map_err(|_| Error::OutOfMemory("encoder staging buffer".into()))?;
    let mut y = 0;
    while y < h {
        let rows = BAND_ROWS.min(h - y);
        let range = y * row_samples..(y + rows) * row_samples;
        band.clear();
        match input.samples {
            Samples::U16(v) => {
                let lut = carrier_lut16();
                for &s in &v[range] {
                    band.extend_from_slice(&lut[usize::from(s)].to_ne_bytes());
                }
            }
            Samples::U8(v) => {
                let lut = carrier_lut8();
                for &s in &v[range] {
                    band.extend_from_slice(&lut[usize::from(s)].to_ne_bytes());
                }
            }
        }
        encoder.push_packed(&band, Unstoppable).map_err(enc_err)?;
        y += rows;
        progress(y as f32 / h as f32);
    }
    encoder.finish().map_err(enc_err)
}
