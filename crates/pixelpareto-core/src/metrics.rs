//! Optional quality measurement.
//!
//! What is measured (docs/pipeline.md, "Quality measurement"):
//! - Reference: the exact code values handed to the encoder (upright, after
//!   the optional sRGB conversion, at source bit depth).
//! - Distorted: the JPEG decoded by zenjpeg to 8-bit, as a typical viewer
//!   displays it. The 8-bit rounding of the decode is part of the measurement.
//! - Same dimensions and sample representation on both sides.
//! - PSNR is over all channels in code-value space normalized to 0–1.
//! - SSIMULACRA 2.1 (fast-ssim2, a port of the reference; on images taller
//!   than 1024 rows it runs in 512-row strips, which can differ from a
//!   whole-frame computation by ~0.02 points at strip seams) treats
//!   code values as sRGB. For wide-gamut images this is an approximation:
//!   the score then describes encoding loss in that space's code values.

use fast_ssim2::{PixelFormat, PixelView, Ssimulacra2Config};
use zenjpeg::decoder::Decoder;
use zenjpeg::encoder::Unstoppable;

use crate::decode::Samples;
use crate::encode::EncodeInput;
use crate::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    /// Peak signal-to-noise ratio in dB (higher is better), capped at 100
    /// (identical or practically identical images).
    pub psnr: f64,
    /// SSIMULACRA 2.1 score: 90+ is visually lossless at normal viewing,
    /// 70–90 high quality, below 50 visibly degraded.
    pub ssimulacra2: f64,
}

/// PSNR reported for identical images.
pub const PSNR_CAP: f64 = 100.0;

/// Rows per SSIMULACRA2 strip: bounds memory on 24+ MP images.
const STRIP_ROWS: usize = 512;

pub fn measure(reference: &EncodeInput<'_>, jpeg: &[u8]) -> Result<Metrics> {
    let pixels = decode_8bit(reference, jpeg)?;
    measure_decoded(reference, &pixels)
}

/// Decode `jpeg` to 8-bit samples (gray or RGB, as `reference`), as a
/// typical viewer does, checking that it matches the reference's size.
pub fn decode_8bit(reference: &EncodeInput<'_>, jpeg: &[u8]) -> Result<Vec<u8>> {
    let gray = reference.channels == 1;
    // zenjpeg's default decoder cap (512 MiB) fails above ~83 MP; allow what
    // this image needs (coefficients + 8-bit output) with headroom.
    let samples =
        u64::from(reference.width) * u64::from(reference.height) * reference.channels as u64;
    let decoded = Decoder::new()
        .max_pixels(crate::decode::MAX_PIXELS)
        .max_memory(samples.saturating_mul(6).saturating_add(256 << 20))
        .output_format(if gray {
            zenjpeg::decoder::PixelFormat::Gray
        } else {
            zenjpeg::decoder::PixelFormat::Rgb
        })
        .decode(jpeg, Unstoppable)
        .map_err(|e| Error::Encoder(format!("could not decode the JPEG for measurement: {e}")))?;
    let (w, h) = decoded.dimensions();
    if (w, h) != (reference.width, reference.height) {
        return Err(Error::Encoder(
            "decoded size differs from the source".into(),
        ));
    }
    let pixels = decoded
        .into_pixels_u8()
        .ok_or_else(|| Error::Encoder("decoder returned no 8-bit pixels".into()))?;
    if pixels.len() != reference.samples.len() {
        return Err(Error::Encoder(
            "decoded sample count differs from the source".into(),
        ));
    }
    Ok(pixels)
}

/// Measure an 8-bit decode (from [`decode_8bit`]) against the reference.
pub fn measure_decoded(reference: &EncodeInput<'_>, pixels: &[u8]) -> Result<Metrics> {
    if pixels.len() != reference.samples.len() {
        return Err(Error::Encoder(
            "decoded sample count differs from the source".into(),
        ));
    }
    Ok(Metrics {
        psnr: psnr(reference.samples, pixels),
        ssimulacra2: ssimulacra2(reference, pixels)?,
    })
}

/// PSNR between reference code values and an 8-bit decode, both normalized to 0–1.
pub fn psnr(reference: &Samples, decoded: &[u8]) -> f64 {
    let n = decoded.len() as f64;
    let se: f64 = match reference {
        Samples::U8(r) => r
            .iter()
            .zip(decoded)
            .map(|(&a, &b)| {
                let d = (f64::from(a) - f64::from(b)) / 255.0;
                d * d
            })
            .sum(),
        Samples::U16(r) => r
            .iter()
            .zip(decoded)
            .map(|(&a, &b)| {
                let d = f64::from(a) / 65535.0 - f64::from(b) / 255.0;
                d * d
            })
            .sum(),
    };
    let mse = se / n;
    // Capped so the value is always finite (JSON has no infinity).
    if mse <= 1e-10 {
        PSNR_CAP
    } else {
        (10.0 * (1.0 / mse).log10()).min(PSNR_CAP)
    }
}

fn ssimulacra2(reference: &EncodeInput<'_>, decoded: &[u8]) -> Result<f64> {
    let (w, h, c) = (
        reference.width,
        reference.height,
        reference.channels as usize,
    );
    let err = |e: fast_ssim2::Ssimulacra2Error| Error::Encoder(format!("SSIMULACRA2: {e}"));
    let view_err = |e: &dyn std::fmt::Display| Error::Encoder(format!("SSIMULACRA2 input: {e}"));
    let gray = c == 1;
    let (ref_bytes, ref_format, ref_bps): (&[u8], PixelFormat, usize) = match reference.samples {
        Samples::U8(v) => (
            v,
            if gray {
                PixelFormat::GRAY8_SRGB
            } else {
                PixelFormat::RGB8_SRGB
            },
            1,
        ),
        Samples::U16(v) => (
            bytemuck::cast_slice(v),
            if gray {
                PixelFormat::GRAY16_SRGB
            } else {
                PixelFormat::RGB16_SRGB
            },
            2,
        ),
    };
    let source = PixelView::new(ref_bytes, w, h, w as usize * c * ref_bps, ref_format)
        .map_err(|e| view_err(&e))?;
    let distorted = PixelView::new(
        decoded,
        w,
        h,
        w as usize * c,
        if gray {
            PixelFormat::GRAY8_SRGB
        } else {
            PixelFormat::RGB8_SRGB
        },
    )
    .map_err(|e| view_err(&e))?;
    let config = if h as usize > STRIP_ROWS * 2 {
        Ssimulacra2Config::strips(STRIP_ROWS)
    } else {
        Ssimulacra2Config::default()
    };
    fast_ssim2::compute_ssimulacra2_with_config(&source, &distorted, &config).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn psnr_of_identical_images_is_capped() {
        assert_eq!(
            psnr(&Samples::U8(vec![0, 128, 255]), &[0, 128, 255]),
            PSNR_CAP
        );
    }

    #[test]
    fn psnr_matches_hand_computation() {
        // One sample off by 1/255 out of 4: MSE = (1/255)^2 / 4.
        let p = psnr(&Samples::U8(vec![10, 20, 30, 40]), &[10, 20, 31, 40]);
        let expected = 10.0 * (4.0 * 255.0f64 * 255.0).log10();
        assert!((p - expected).abs() < 1e-9);
    }

    #[test]
    fn psnr_compares_16bit_on_the_same_scale() {
        // 16-bit 257*x equals 8-bit x exactly.
        let r = Samples::U16(vec![0, 257 * 100, 65535]);
        assert_eq!(psnr(&r, &[0, 100, 255]), PSNR_CAP);
    }
}
