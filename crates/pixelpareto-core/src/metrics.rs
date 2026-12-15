//! Optional quality measurement.
//!
//! What is measured (docs/pipeline.md, "Quality measurement"):
//! - Reference: the exact code values handed to the encoder (upright, after
//!   the optional sRGB conversion, at source bit depth).
//! - Distorted: the JPEG decoded by zenjpeg to 8-bit, as a typical viewer
//!   displays it. The 8-bit rounding of the decode is part of the measurement.
//! - Same dimensions and sample representation on both sides.
//! - PSNR is over all channels in code-value space normalized to 0–1.
//! - SSIMULACRA 2.1 (fast-ssim2, a bit-exact port of the reference) treats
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
    /// Peak signal-to-noise ratio in dB (higher is better; ∞ when identical).
    pub psnr: f64,
    /// SSIMULACRA 2.1 score: 90+ is visually lossless at normal viewing,
    /// 70–90 high quality, below 50 visibly degraded.
    pub ssimulacra2: f64,
}

/// Rows per SSIMULACRA2 strip: bounds memory on 24+ MP images.
const STRIP_ROWS: usize = 512;

pub fn measure(reference: &EncodeInput<'_>, jpeg: &[u8]) -> Result<Metrics> {
    let gray = reference.channels == 1;
    let decoded = Decoder::new()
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
        .pixels_u8()
        .ok_or_else(|| Error::Encoder("decoder returned no 8-bit pixels".into()))?;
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
    if mse == 0.0 {
        f64::INFINITY
    } else {
        10.0 * (1.0 / mse).log10()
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
    fn psnr_of_identical_8bit_is_infinite() {
        assert_eq!(
            psnr(&Samples::U8(vec![0, 128, 255]), &[0, 128, 255]),
            f64::INFINITY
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
        assert_eq!(psnr(&r, &[0, 100, 255]), f64::INFINITY);
    }
}
