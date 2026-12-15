//! Single-image comparison: the engine behind the web app's comparison view.
//!
//! A [`Preview`] holds one prepared source (the exact encoder input of a
//! conversion: upright, color-processed, at source precision) and the 8-bit
//! decode of the last JPEG made from it. [`Preview::encode`] runs the real
//! pipeline and [`Preview::measure`] the batch's measurement, so the size and
//! metrics are those of the file a batch would write with the same settings. [`Preview::render`] returns display
//! pixels (8-bit sRGB RGBA) of any region at any output size, so the caller
//! never needs the full-resolution image: a downscaled overview plus 1:1
//! crops of what is visible.
//!
//! Display color: when the encoder input is not sRGB (a wide-gamut source
//! kept in its own space), both the source and the decoded JPEG are
//! converted with the same [`SrgbConverter`] the pipeline uses for
//! "convert to sRGB". Downscaling averages in linear light. Nothing here
//! influences the output.

use serde::Serialize;

use crate::color::{SrgbConverter, carrier_lut16, linear_to_srgb};
use crate::decode::Samples;
use crate::encode::EncodeInput;
use crate::metrics::Metrics;
use crate::pipeline::{self, ConversionReport, Hooks, Prepared};
use crate::settings::{ColorHandling, Measure, Settings};
use crate::{Error, Result, metrics};

/// Largest render output (pixels): 16 MP, 64 MB of RGBA.
pub const MAX_RENDER_PIXELS: u64 = 4096 * 4096;

/// What [`Preview::render`] shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layer {
    /// The encoder input.
    Source,
    /// The decoded JPEG of the last [`Preview::encode`].
    Jpeg,
    /// Per-channel absolute difference of the code values (what PSNR
    /// measures), amplified.
    Difference,
}

impl Layer {
    pub fn from_index(i: u32) -> Option<Layer> {
        match i {
            0 => Some(Layer::Source),
            1 => Some(Layer::Jpeg),
            2 => Some(Layer::Difference),
            _ => None,
        }
    }
}

/// A region of the upright image, in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewInfo {
    /// Upright dimensions.
    pub width: u32,
    pub height: u32,
    pub channels: u8,
    pub bits_per_sample: u8,
    /// The color handling the pixels were prepared for.
    pub color: ColorHandling,
    /// The source and JPEG are converted to sRGB for display.
    pub display_converted: bool,
    pub warnings: Vec<String>,
}

pub struct Preview {
    prepared: Prepared,
    source_to_srgb: Option<SrgbConverter>,
    jpeg_to_srgb: Option<SrgbConverter>,
    /// 8-bit decode of the last JPEG (same layout as the source samples).
    jpeg: Option<Vec<u8>>,
    warnings: Vec<String>,
}

impl Preview {
    /// Decode and prepare `input` for `handling`.
    pub fn open(input: Vec<u8>, handling: ColorHandling, hooks: &mut dyn Hooks) -> Result<Preview> {
        let prepared = pipeline::prepare(input, handling, hooks)?;
        let img = prepared.image();
        let outcome = prepared.color_outcome(&Settings {
            color: handling,
            ..Settings::default()
        });
        let mut warnings = Vec::new();
        let (source_to_srgb, jpeg_to_srgb) = match (outcome.is_srgb(), &img.metadata.icc) {
            (false, Some(icc)) => {
                let both = SrgbConverter::new(icc, img.channels, img.samples.bits())
                    .and_then(|s| Ok((s, SrgbConverter::new(icc, img.channels, 8)?)));
                match both {
                    Ok((s, j)) => (Some(s), Some(j)),
                    Err(e) => {
                        warnings.push(format!("The comparison shows unconverted code values: {e}"));
                        (None, None)
                    }
                }
            }
            _ => (None, None),
        };
        Ok(Preview {
            prepared,
            source_to_srgb,
            jpeg_to_srgb,
            jpeg: None,
            warnings,
        })
    }

    pub fn info(&self) -> PreviewInfo {
        let img = self.prepared.image();
        PreviewInfo {
            width: img.width,
            height: img.height,
            channels: img.channels,
            bits_per_sample: img.info.bits_per_sample,
            color: self.prepared.handling(),
            display_converted: self.source_to_srgb.is_some(),
            warnings: self.warnings.clone(),
        }
    }

    pub fn handling(&self) -> ColorHandling {
        self.prepared.handling()
    }

    /// Encode with `settings` exactly as a batch would (the JPEG itself is
    /// discarded) and keep its 8-bit decode for [`Preview::render`] and
    /// [`Preview::measure`]. The report has metrics only in target mode
    /// (the search measures anyway); measuring is a separate step because
    /// it takes much longer than encoding. `settings.color` must match
    /// [`Preview::handling`].
    pub fn encode(
        &mut self,
        settings: &Settings,
        hooks: &mut dyn Hooks,
    ) -> Result<ConversionReport> {
        // Release the previous decode before the encoder's memory peak.
        self.jpeg = None;
        let unmeasured = Settings {
            measure: Measure::Off,
            ..settings.clone()
        };
        let conversion = pipeline::finish(&mut self.prepared, &unmeasured, hooks)?;
        let pixels = metrics::decode_8bit(&self.view(), &conversion.jpeg)?;
        drop(conversion.jpeg);
        self.jpeg = Some(pixels);
        Ok(conversion.report)
    }

    /// PSNR and SSIMULACRA2 of the last encode, measured as a batch with
    /// "measure" on does.
    pub fn measure(&self) -> Result<Metrics> {
        let pixels = self
            .jpeg
            .as_deref()
            .ok_or_else(|| Error::InvalidSettings("nothing has been encoded yet".into()))?;
        metrics::measure_decoded(&self.view(), pixels)
    }

    fn view(&self) -> EncodeInput<'_> {
        let img = self.prepared.image();
        EncodeInput {
            width: img.width,
            height: img.height,
            channels: img.channels,
            samples: &img.samples,
        }
    }

    /// Display pixels (sRGB, RGBA, 8-bit, row-major) of `rect` resampled to
    /// `out_w` × `out_h`: area average in linear light when shrinking,
    /// nearest neighbour when enlarging. `gain` amplifies the difference
    /// layer (1 = unamplified).
    pub fn render(
        &self,
        layer: Layer,
        rect: Rect,
        out_w: u32,
        out_h: u32,
        gain: f32,
    ) -> Result<Vec<u8>> {
        let img = self.prepared.image();
        let bad = |m: &str| Error::InvalidSettings(format!("render request: {m}"));
        if rect.w == 0 || rect.h == 0 || out_w == 0 || out_h == 0 {
            return Err(bad("empty region"));
        }
        if u64::from(rect.x) + u64::from(rect.w) > u64::from(img.width)
            || u64::from(rect.y) + u64::from(rect.h) > u64::from(img.height)
        {
            return Err(bad("region outside the image"));
        }
        if u64::from(out_w) * u64::from(out_h) > MAX_RENDER_PIXELS {
            return Err(bad("output too large"));
        }
        if !(gain.is_finite() && gain > 0.0) {
            return Err(bad("invalid gain"));
        }
        let jpeg = match layer {
            Layer::Source => None,
            Layer::Jpeg | Layer::Difference => Some(
                self.jpeg
                    .as_deref()
                    .ok_or_else(|| bad("nothing has been encoded yet"))?,
            ),
        };

        let c = usize::from(img.channels);
        let (w, rw, rh) = (img.width as usize, rect.w as usize, rect.h as usize);
        let (ow, oh) = (out_w as usize, out_h as usize);
        // Source span of output pixel `o`. In u64: usize is 32-bit in WASM
        // and out × in can exceed it.
        let span = |o: usize, n_out: usize, n_in: usize| {
            let (o, n_out, n_in) = (o as u64, n_out as u64, n_in as u64);
            let a = o * n_in / n_out;
            let b = ((o + 1) * n_in / n_out).max(a + 1);
            (a as usize, b as usize)
        };
        let cols: Vec<(usize, usize)> = (0..ow).map(|o| span(o, ow, rw)).collect();

        let mut out: Vec<u8> = Vec::new();
        out.try_reserve_exact(ow * oh * 4)
            .map_err(|_| Error::OutOfMemory("comparison view".into()))?;
        out.resize(ow * oh * 4, 255);

        // One band of source rows at a time, as display sRGB16 code values
        // (or normalized differences): bounded memory for any region.
        let mut band16: Vec<u16> = Vec::new();
        let mut bandf: Vec<f32> = Vec::new();
        let mut cached: Option<(usize, usize)> = None;
        let lin = carrier_lut16();
        let enc = lin_to_srgb8();
        let src_max = if img.samples.bits() == 16 {
            65535.0
        } else {
            255.0
        };

        for oy in 0..oh {
            let (y0, y1) = span(oy, oh, rh);
            if cached != Some((y0, y1)) {
                cached = Some((y0, y1));
                let rows = (rect.y as usize + y0)..(rect.y as usize + y1);
                let range = |row: usize| {
                    let start = (row * w + rect.x as usize) * c;
                    start..start + rw * c
                };
                match layer {
                    Layer::Source => {
                        band16.clear();
                        for row in rows {
                            match &img.samples {
                                Samples::U8(v) => {
                                    band16.extend(v[range(row)].iter().map(|&s| u16::from(s)))
                                }
                                Samples::U16(v) => band16.extend_from_slice(&v[range(row)]),
                            }
                        }
                        to_srgb16(
                            &mut band16,
                            self.source_to_srgb.as_ref(),
                            img.samples.bits(),
                        )?;
                    }
                    Layer::Jpeg => {
                        let j = jpeg.expect("checked");
                        band16.clear();
                        for row in rows {
                            band16.extend(j[range(row)].iter().map(|&s| u16::from(s)));
                        }
                        to_srgb16(&mut band16, self.jpeg_to_srgb.as_ref(), 8)?;
                    }
                    Layer::Difference => {
                        let j = jpeg.expect("checked");
                        bandf.clear();
                        for row in rows {
                            let r = range(row);
                            let jr = &j[r.clone()];
                            match &img.samples {
                                Samples::U8(v) => {
                                    bandf.extend(v[r].iter().zip(jr).map(|(&a, &b)| {
                                        (f32::from(a) - f32::from(b)).abs() / 255.0
                                    }))
                                }
                                Samples::U16(v) => {
                                    bandf.extend(v[r].iter().zip(jr).map(|(&a, &b)| {
                                        (f32::from(a) / src_max - f32::from(b) / 255.0).abs()
                                    }))
                                }
                            }
                        }
                    }
                }
            }
            let rows = y1 - y0;
            for (ox, &(x0, x1)) in cols.iter().enumerate() {
                let o = (oy * ow + ox) * 4;
                let n = ((x1 - x0) * rows) as f32;
                let mut acc = [0f32; 3];
                for r in 0..rows {
                    for x in x0..x1 {
                        let i = (r * rw + x) * c;
                        for (k, a) in acc.iter_mut().enumerate().take(c) {
                            *a += match layer {
                                Layer::Difference => bandf[i + k],
                                _ if n == 1.0 => f32::from(band16[i + k]),
                                _ => lin[usize::from(band16[i + k])],
                            };
                        }
                    }
                }
                for k in 0..3 {
                    let v = acc[if c == 1 { 0 } else { k }];
                    out[o + k] = match layer {
                        Layer::Difference => ((v / n * gain).min(1.0) * 255.0).round() as u8,
                        // A single source pixel: exact 16 → 8-bit rounding.
                        _ if n == 1.0 => ((v as u32 * 255 + 32767) / 65535) as u8,
                        _ => enc[((v / n).clamp(0.0, 1.0) * LIN_STEPS as f32).round() as usize],
                    };
                }
            }
        }
        Ok(out)
    }
}

/// Code values of `bits` → display sRGB16, converting when the space is
/// not sRGB.
fn to_srgb16(band: &mut [u16], converter: Option<&SrgbConverter>, bits: u8) -> Result<()> {
    match converter {
        Some(conv) => conv.convert(band),
        None => {
            if bits == 8 {
                band.iter_mut().for_each(|v| *v *= 257);
            }
            Ok(())
        }
    }
}

const LIN_STEPS: usize = 16384;

/// Linear light (0–1 in `LIN_STEPS` steps) → 8-bit sRGB; under 0.25 codes
/// of error, which only display averaging uses.
fn lin_to_srgb8() -> &'static [u8] {
    static LUT: std::sync::OnceLock<Box<[u8]>> = std::sync::OnceLock::new();
    LUT.get_or_init(|| {
        (0..=LIN_STEPS)
            .map(|i| (linear_to_srgb(i as f64 / LIN_STEPS as f64) * 255.0).round() as u8)
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::NativeHooks;
    use crate::synth;
    use proptest::prelude::*;

    proptest! {
        // Render requests come from page script: any numbers must give
        // pixels of the requested size or an error, never a panic.
        #![proptest_config(ProptestConfig::with_cases(64))]
        #[test]
        fn render_never_panics(
            layer in 0u32..4,
            x in prop_oneof![0u32..40, any::<u32>()],
            y in prop_oneof![0u32..30, any::<u32>()],
            w in prop_oneof![0u32..45, any::<u32>()],
            h in prop_oneof![0u32..35, any::<u32>()],
            ow in prop_oneof![0u32..90, any::<u32>()],
            oh in prop_oneof![0u32..70, any::<u32>()],
            gain in prop_oneof![Just(1.0f32), any::<f32>()],
        ) {
            static P: std::sync::OnceLock<std::sync::Mutex<Preview>> = std::sync::OnceLock::new();
            let p = P.get_or_init(|| {
                let tiff = synth::encode_tiff(&synth::photo_like(40, 30, 9), &Default::default()).unwrap();
                let mut p = Preview::open(tiff, ColorHandling::Preserve, &mut NativeHooks::default()).unwrap();
                p.encode(&Settings::default(), &mut NativeHooks::default()).unwrap();
                std::sync::Mutex::new(p)
            });
            let p = p.lock().unwrap();
            if let Some(layer) = Layer::from_index(layer)
                && let Ok(px) = p.render(layer, Rect { x, y, w, h }, ow, oh, gain)
            {
                prop_assert_eq!(px.len() as u64, u64::from(ow) * u64::from(oh) * 4);
            }
        }
    }

    fn open(
        img: &synth::SynthImage,
        opts: &synth::TiffOptions,
        handling: ColorHandling,
    ) -> Preview {
        let tiff = synth::encode_tiff(img, opts).unwrap();
        Preview::open(tiff, handling, &mut NativeHooks::default()).unwrap()
    }

    #[test]
    fn encode_matches_a_batch_conversion_byte_for_byte_in_size() {
        let img = synth::photo_like(96, 64, 3);
        let tiff = synth::encode_tiff(&img, &Default::default()).unwrap();
        let mut p = Preview::open(
            tiff.clone(),
            ColorHandling::Preserve,
            &mut NativeHooks::default(),
        )
        .unwrap();
        for q in [60.0, 90.0] {
            let settings = Settings {
                quality: q,
                ..Settings::default()
            };
            let r = p.encode(&settings, &mut NativeHooks::default()).unwrap();
            let batch = crate::convert(&tiff, &settings).unwrap();
            assert_eq!(r.output.bytes, batch.jpeg.len(), "Q{q}");
            assert!(r.metrics.is_none(), "measuring is a separate step");
        }
    }

    #[test]
    fn metrics_equal_a_measured_batch_conversion() {
        let img = synth::photo_like(80, 48, 5);
        let tiff = synth::encode_tiff(&img, &Default::default()).unwrap();
        let settings = Settings {
            quality: 75.0,
            measure: Measure::Full,
            ..Settings::default()
        };
        let mut p = Preview::open(
            tiff.clone(),
            ColorHandling::Preserve,
            &mut NativeHooks::default(),
        )
        .unwrap();
        assert!(p.measure().is_err(), "nothing encoded yet");
        p.encode(&settings, &mut NativeHooks::default()).unwrap();
        let batch = crate::convert(&tiff, &settings).unwrap();
        assert_eq!(Some(p.measure().unwrap()), batch.report.metrics);
        // Target mode measures during its search; the report says so.
        let target = Settings {
            target_ssimulacra2: Some(70.0),
            ..settings
        };
        let r = p.encode(&target, &mut NativeHooks::default()).unwrap();
        assert!(r.metrics.is_some());
    }

    #[test]
    fn wrong_color_handling_is_refused() {
        let img = synth::photo_like(16, 16, 1);
        let mut p = open(&img, &Default::default(), ColorHandling::Preserve);
        let s = Settings {
            color: ColorHandling::ConvertToSrgb,
            ..Settings::default()
        };
        assert!(p.encode(&s, &mut NativeHooks::default()).is_err());
    }

    #[test]
    fn one_to_one_source_render_is_the_8bit_rounding_of_srgb_samples() {
        let img = synth::photo_like(32, 20, 2);
        let p = open(&img, &Default::default(), ColorHandling::Preserve);
        let out = p
            .render(
                Layer::Source,
                Rect {
                    x: 4,
                    y: 3,
                    w: 10,
                    h: 7,
                },
                10,
                7,
                1.0,
            )
            .unwrap();
        let Samples::U16(src) = &p.prepared.image().samples else {
            panic!("16-bit fixture")
        };
        for y in 0..7 {
            for x in 0..10 {
                for k in 0..3 {
                    let s = src[((y + 3) * 32 + x + 4) * 3 + k];
                    let expect = (f64::from(s) / 257.0).round() as u8;
                    assert_eq!(out[(y * 10 + x) * 4 + k], expect);
                }
                assert_eq!(out[(y * 10 + x) * 4 + 3], 255);
            }
        }
    }

    #[test]
    fn downscaling_averages_in_linear_light() {
        // A 2×1 black/white pair averages to linear 0.5 → sRGB 188, not 128.
        let img = synth::SynthImage {
            width: 2,
            height: 1,
            channels: 3,
            samples: Samples::U16(vec![0, 0, 0, 65535, 65535, 65535]),
        };
        let p = open(&img, &Default::default(), ColorHandling::Preserve);
        let out = p
            .render(
                Layer::Source,
                Rect {
                    x: 0,
                    y: 0,
                    w: 2,
                    h: 1,
                },
                1,
                1,
                1.0,
            )
            .unwrap();
        assert_eq!(&out[..3], &[188, 188, 188]);
    }

    #[test]
    fn wide_gamut_source_is_displayed_as_its_srgb_conversion() {
        // The same Adobe RGB file, kept in Adobe RGB and converted to sRGB
        // by the pipeline, must look the same in the comparison view.
        let img = synth::photo_like(24, 16, 4);
        let opts = synth::TiffOptions {
            icc: Some(crate::color::compact::ADOBE_RGB.to_vec()),
            ..Default::default()
        };
        let kept = open(&img, &opts, ColorHandling::Preserve);
        let converted = open(&img, &opts, ColorHandling::ConvertToSrgb);
        assert!(kept.info().display_converted);
        assert!(!converted.info().display_converted);
        let r = Rect {
            x: 0,
            y: 0,
            w: 24,
            h: 16,
        };
        let a = kept.render(Layer::Source, r, 24, 16, 1.0).unwrap();
        let b = converted.render(Layer::Source, r, 24, 16, 1.0).unwrap();
        assert_eq!(a, b);
        // ...and differs from showing the Adobe RGB code values as sRGB.
        let Samples::U16(raw) = &kept.prepared.image().samples else {
            panic!("16-bit")
        };
        let naive: Vec<u8> = raw
            .iter()
            .map(|&v| (f64::from(v) / 257.0).round() as u8)
            .collect();
        let shown: Vec<u8> = a.chunks(4).flat_map(|p| p[..3].to_vec()).collect();
        assert_ne!(naive, shown);
    }

    #[test]
    fn jpeg_and_difference_layers_need_an_encode() {
        let img = synth::photo_like(16, 16, 1);
        let mut p = open(&img, &Default::default(), ColorHandling::Preserve);
        let r = Rect {
            x: 0,
            y: 0,
            w: 16,
            h: 16,
        };
        assert!(p.render(Layer::Jpeg, r, 16, 16, 1.0).is_err());
        p.encode(&Settings::default(), &mut NativeHooks::default())
            .unwrap();
        let jpeg = p.render(Layer::Jpeg, r, 16, 16, 1.0).unwrap();
        let src = p.render(Layer::Source, r, 16, 16, 1.0).unwrap();
        let diff1 = p.render(Layer::Difference, r, 16, 16, 1.0).unwrap();
        let diff8 = p.render(Layer::Difference, r, 16, 16, 8.0).unwrap();
        // The JPEG is close to the source, the difference small and amplified by the gain.
        let mean_err = jpeg
            .iter()
            .zip(&src)
            .map(|(a, b)| u32::from(a.abs_diff(*b)))
            .sum::<u32>() as f64
            / jpeg.len() as f64;
        assert!(mean_err < 10.0, "{mean_err}");
        let sum = |v: &[u8]| {
            v.chunks(4)
                .map(|p| u32::from(p[0]) + u32::from(p[1]) + u32::from(p[2]))
                .sum::<u32>()
        };
        assert!(sum(&diff8) > sum(&diff1) * 4);
        assert!(sum(&diff1) > 0);
    }

    #[test]
    fn identical_pixels_give_a_black_difference() {
        // Flat mid-gray survives JPEG at quality 100 exactly.
        let img = synth::SynthImage {
            width: 16,
            height: 16,
            channels: 1,
            samples: Samples::U8(vec![128; 256]),
        };
        let mut p = open(&img, &Default::default(), ColorHandling::Preserve);
        let s = Settings {
            quality: 100.0,
            ..Settings::default()
        };
        p.encode(&s, &mut NativeHooks::default()).unwrap();
        let r = Rect {
            x: 0,
            y: 0,
            w: 16,
            h: 16,
        };
        let d = p.render(Layer::Difference, r, 8, 8, 16.0).unwrap();
        assert!(d.chunks(4).all(|px| px[..3] == [0, 0, 0]));
        // Gray is shown as neutral RGB.
        let g = p.render(Layer::Source, r, 4, 4, 1.0).unwrap();
        assert!(g.chunks(4).all(|px| px == [128, 128, 128, 255]));
    }

    #[test]
    fn bad_render_requests_are_errors_not_panics() {
        let img = synth::photo_like(16, 16, 1);
        let p = open(&img, &Default::default(), ColorHandling::Preserve);
        let ok = Rect {
            x: 0,
            y: 0,
            w: 16,
            h: 16,
        };
        for (r, ow, oh, g) in [
            (
                Rect {
                    x: 0,
                    y: 0,
                    w: 0,
                    h: 16,
                },
                4,
                4,
                1.0,
            ),
            (
                Rect {
                    x: 8,
                    y: 0,
                    w: 9,
                    h: 16,
                },
                4,
                4,
                1.0,
            ),
            (
                Rect {
                    x: u32::MAX,
                    y: 0,
                    w: 2,
                    h: 2,
                },
                4,
                4,
                1.0,
            ),
            (ok, 0, 4, 1.0),
            (ok, 5000, 5000, 1.0),
            (ok, 4, 4, f32::NAN),
            (ok, 4, 4, 0.0),
        ] {
            assert!(
                p.render(Layer::Source, r, ow, oh, g).is_err(),
                "{r:?} {ow}×{oh} {g}"
            );
        }
        // Enlarging is allowed (nearest neighbour).
        let up = p
            .render(
                Layer::Source,
                Rect {
                    x: 0,
                    y: 0,
                    w: 2,
                    h: 2,
                },
                4,
                4,
                1.0,
            )
            .unwrap();
        assert_eq!(&up[0..4], &up[4..8]);
    }
}
