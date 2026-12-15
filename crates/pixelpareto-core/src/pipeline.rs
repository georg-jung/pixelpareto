//! One-file conversion: decode → upright → color → encode → metadata → measure.

use serde::Serialize;

use crate::Result;
use crate::color::{self, ColorOutcome};
use crate::decode::{self, SourceInfo};
use crate::encode::{self, EncodeInput, EncodeParams};
use crate::metadata::{self, MetadataReport, OutputFacts};
use crate::metrics::{self, Metrics};
use crate::orientation;
use crate::settings::{Measure, Settings};

/// The converted JPEG and what happened.
#[derive(Debug)]
pub struct Conversion {
    pub jpeg: Vec<u8>,
    pub report: ConversionReport,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversionReport {
    pub input: InputReport,
    pub output: OutputReport,
    pub color: ColorOutcome,
    pub metadata: MetadataReport,
    pub metrics: Option<Metrics>,
    /// Present when a target SSIMULACRA2 was requested.
    pub target: Option<crate::target::TargetReport>,
    pub timings_ms: Timings,
    /// All warnings from every stage, for display.
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputReport {
    #[serde(flatten)]
    pub source: SourceInfo,
    /// Stored (not upright) dimensions.
    pub width: u32,
    pub height: u32,
    /// EXIF orientation that was applied to the pixels (1 = none).
    pub orientation: u16,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputReport {
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
    /// Requested settings, resolved.
    pub encode: EncodeParams,
    /// The trellis zenjpeg used; depends on the image size (see
    /// [`crate::encode::trellis`]).
    pub trellis: crate::encode::Trellis,
    /// Adaptive quantization was requested and had an effect (it has none
    /// on the legacy trellis).
    pub adaptive_quantization_applied: bool,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timings {
    pub decode: f64,
    pub color: f64,
    pub encode: f64,
    pub metadata: f64,
    pub measure: f64,
}

/// Pipeline stage, for progress reporting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Decode,
    Color,
    Encode,
    Metadata,
    Measure,
}

impl Stage {
    pub fn index(self) -> u32 {
        self as u32
    }
}

/// Environment hooks. Wall-clock time is injected because
/// `std::time::Instant` is unavailable on `wasm32-unknown-unknown`.
pub trait Hooks {
    /// Milliseconds from an arbitrary origin.
    fn now_ms(&self) -> f64;
    /// `fraction` is 0–1 within `stage`.
    fn progress(&mut self, stage: Stage, fraction: f32);
}

/// Hooks for native callers: real clock, no progress.
pub struct NativeHooks {
    #[cfg(not(target_arch = "wasm32"))]
    start: std::time::Instant,
}

impl Default for NativeHooks {
    fn default() -> Self {
        Self {
            #[cfg(not(target_arch = "wasm32"))]
            start: std::time::Instant::now(),
        }
    }
}

impl Hooks for NativeHooks {
    fn now_ms(&self) -> f64 {
        #[cfg(not(target_arch = "wasm32"))]
        return self.start.elapsed().as_secs_f64() * 1000.0;
        #[cfg(target_arch = "wasm32")]
        0.0
    }
    fn progress(&mut self, _: Stage, _: f32) {}
}

/// Convert one file held in memory.
pub fn convert(input: &[u8], settings: &Settings) -> Result<Conversion> {
    convert_with(input, settings, &mut NativeHooks::default())
}

/// Convert, consuming the input so its memory is released right after
/// decoding (matters in WASM, where a 24 MP uncompressed TIFF is 144 MB).
pub fn convert_owned(
    input: Vec<u8>,
    settings: &Settings,
    hooks: &mut dyn Hooks,
) -> Result<Conversion> {
    run(Input::Owned(input), settings, hooks)
}

pub fn convert_with(
    input: &[u8],
    settings: &Settings,
    hooks: &mut dyn Hooks,
) -> Result<Conversion> {
    run(Input::Borrowed(input), settings, hooks)
}

enum Input<'a> {
    Owned(Vec<u8>),
    Borrowed(&'a [u8]),
}

fn run(input: Input<'_>, settings: &Settings, hooks: &mut dyn Hooks) -> Result<Conversion> {
    settings.validate()?;
    let mut timings = Timings::default();

    hooks.progress(Stage::Decode, 0.0);
    let t = hooks.now_ms();
    let (mut image, input_bytes) = match input {
        Input::Owned(v) => {
            let len = v.len();
            let img = decode::decode(&v)?;
            drop(v);
            (img, len)
        }
        Input::Borrowed(v) => (decode::decode(v)?, v.len()),
    };
    let (stored_w, stored_h) = (image.width, image.height);
    let orientation = image.orientation;
    orientation::make_upright(&mut image, orientation);
    timings.decode = hooks.now_ms() - t;

    hooks.progress(Stage::Color, 0.0);
    let t = hooks.now_ms();
    let color = color::apply(&mut image, settings.color, &settings.metadata)?;
    timings.color = hooks.now_ms() - t;

    hooks.progress(Stage::Encode, 0.0);
    let t = hooks.now_ms();
    let mut params = EncodeParams::from_settings(settings, image.channels == 1);
    let mut target_report = None;
    let mut target_metrics = None;
    let mut size_warning = None;
    // SSIMULACRA2 needs at least 8×8 pixels: smaller images get the
    // starting quality instead of a search.
    let target = settings.target_ssimulacra2.filter(|_| {
        let ok = image.width >= 8 && image.height >= 8;
        if !ok {
            size_warning = Some(format!(
                "Target quality needs at least 8×8 pixels; encoded at quality {}.",
                params.quality
            ));
        }
        ok
    });
    let bare = match target {
        // Nothing needs the pixels after encoding: release them before the
        // encoder's memory peak.
        None if settings.measure == Measure::Off => {
            let samples =
                std::mem::replace(&mut image.samples, crate::decode::Samples::U8(Vec::new()));
            encode::encode_owned(
                image.width,
                image.height,
                image.channels,
                samples,
                &params,
                &mut |f| hooks.progress(Stage::Encode, f),
            )?
        }
        None => encode::encode(&view(&image), &params, &mut |f| {
            hooks.progress(Stage::Encode, f)
        })?,
        Some(t) => {
            // Chroma is fixed for the whole search (see target.rs).
            if params.chroma.is_some() {
                params.chroma = Some(crate::target::resolve_chroma(settings.chroma, t));
            }
            let r = crate::target::search(&view(&image), &params, t, &mut |f| {
                hooks.progress(Stage::Encode, f)
            })?;
            params = r.params;
            target_metrics = Some(r.metrics);
            target_report = Some(r.report);
            r.jpeg
        }
    };
    timings.encode = hooks.now_ms() - t;

    hooks.progress(Stage::Metadata, 0.0);
    let t = hooks.now_ms();
    let facts = OutputFacts {
        width: image.width,
        height: image.height,
        color_space: match color.output_standard {
            Some(color::Standard::Srgb | color::Standard::GraySrgb) => {
                metadata::OutputColorSpace::Srgb
            }
            Some(color::Standard::AdobeRgb) => metadata::OutputColorSpace::AdobeRgb,
            _ => metadata::OutputColorSpace::Other,
        },
        axes_swapped: (5..=8).contains(&orientation),
        grayscale: image.channels == 1,
    };
    let mut prepared = metadata::prepare(&image.metadata, &settings.metadata, &facts);
    if let Some(label) = &color.embedded_profile {
        prepared.report.written.push(format!("ICC: {label}"));
    }
    let jpeg = metadata::inject(&bare, &prepared, color.icc.as_deref())?;
    drop(bare);
    timings.metadata = hooks.now_ms() - t;

    let mut measure_warning = None;
    let metrics = if target_metrics.is_some() {
        // Already measured on these exact pixels during the search.
        target_metrics
    } else if settings.measure == Measure::Full {
        hooks.progress(Stage::Measure, 0.0);
        let t = hooks.now_ms();
        // Measuring is optional: a failure must not cost the user the JPEG.
        let m = metrics::measure(&view(&image), &jpeg);
        timings.measure = hooks.now_ms() - t;
        match m {
            Ok(m) => Some(m),
            Err(e) => {
                measure_warning = Some(format!("Quality could not be measured: {e}"));
                None
            }
        }
    } else {
        None
    };

    let mut warnings = image.info.warnings.clone();
    warnings.extend(measure_warning);
    warnings.extend(size_warning);
    if let Some(t) = &target_report
        && !t.reached
    {
        let best = t
            .attempts
            .iter()
            .find(|a| a.quality == t.chosen_quality)
            .map(|a| format!("best attempt scores {:.1}", a.ssimulacra2))
            .unwrap_or_else(|| "best attempt used".to_owned());
        warnings.push(format!(
            "Target SSIMULACRA2 {} not reached; {best} (quality {}).",
            t.target, t.chosen_quality
        ));
    }
    warnings.extend(color.warnings.iter().cloned());
    warnings.extend(prepared.report.warnings.iter().cloned());

    let report = ConversionReport {
        input: InputReport {
            source: image.info.clone(),
            width: stored_w,
            height: stored_h,
            orientation,
            bytes: input_bytes,
        },
        output: {
            let trellis = crate::encode::trellis(image.width, image.height, &params);
            OutputReport {
                width: image.width,
                height: image.height,
                bytes: jpeg.len(),
                encode: params,
                trellis,
                adaptive_quantization_applied: params.adaptive_quantization
                    && trellis != crate::encode::Trellis::Legacy,
            }
        },
        color,
        metadata: prepared.report,
        metrics,
        target: target_report,
        timings_ms: timings,
        warnings,
    };
    Ok(Conversion { jpeg, report })
}

/// The encoder's view of an upright, color-processed image.
fn view(img: &crate::decode::DecodedImage) -> EncodeInput<'_> {
    EncodeInput {
        width: img.width,
        height: img.height,
        channels: img.channels,
        samples: &img.samples,
    }
}
