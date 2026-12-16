//! Color handling.
//!
//! Invariants (see docs/pipeline.md, "Color"):
//! - Pixels are kept as the source's *code values* (gamma-encoded, in the
//!   source's color space) unless the user asked to convert to sRGB.
//! - The JPEG carries the source's color space via its ICC profile. A
//!   recognized standard profile is replaced by a numerically equivalent
//!   compact CC0 profile (≈0.4–0.7 KB instead of 3+ KB).
//! - A wide-gamut image is never written without its profile, because every
//!   viewer would then misread it as sRGB.
//! - The JPEG stores the source's code values for *any* RGB space (the
//!   encoder gets YCbCr computed from code values; see `encode.rs`), and
//!   the embedded profile says what they mean.

use std::sync::{Arc, OnceLock};

use moxcms::{
    ColorProfile, DataColorSpace, Layout, RenderingIntent, ToneReprCurve, TransformOptions,
};
use serde::Serialize;

use crate::decode::{DecodedImage, Samples};
use crate::settings::{ColorHandling, MetadataSettings};
use crate::{Error, Result};

/// CC0 compact profiles from github.com/saucecontrol/Compact-ICC-Profiles.
pub mod compact {
    pub const SRGB: &[u8] = include_bytes!("../../../assets/icc/sRGB-v2-magic.icc");
    pub const DISPLAY_P3: &[u8] = include_bytes!("../../../assets/icc/DisplayP3-v2-magic.icc");
    pub const ADOBE_RGB: &[u8] = include_bytes!("../../../assets/icc/AdobeCompat-v2.icc");
    pub const PROPHOTO: &[u8] = include_bytes!("../../../assets/icc/ProPhoto-v2-magic.icc");
    pub const GRAY_SRGB: &[u8] = include_bytes!("../../../assets/icc/sGrey-v2-magic.icc");
}

/// Standard color spaces we recognize.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Standard {
    #[serde(rename = "sRGB")]
    Srgb,
    #[serde(rename = "Display P3")]
    DisplayP3,
    #[serde(rename = "Adobe RGB (1998)")]
    AdobeRgb,
    #[serde(rename = "ProPhoto RGB")]
    ProPhoto,
    #[serde(rename = "Gray (sRGB curve)")]
    GraySrgb,
}

impl Standard {
    pub const ALL: [Standard; 5] = [
        Standard::Srgb,
        Standard::DisplayP3,
        Standard::AdobeRgb,
        Standard::ProPhoto,
        Standard::GraySrgb,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Standard::Srgb => "sRGB",
            Standard::DisplayP3 => "Display P3",
            Standard::AdobeRgb => "Adobe RGB (1998)",
            Standard::ProPhoto => "ProPhoto RGB",
            Standard::GraySrgb => "Gray (sRGB curve)",
        }
    }

    pub fn compact_icc(self) -> &'static [u8] {
        match self {
            Standard::Srgb => compact::SRGB,
            Standard::DisplayP3 => compact::DISPLAY_P3,
            Standard::AdobeRgb => compact::ADOBE_RGB,
            Standard::ProPhoto => compact::PROPHOTO,
            Standard::GraySrgb => compact::GRAY_SRGB,
        }
    }

    fn is_gray(self) -> bool {
        self == Standard::GraySrgb
    }

    fn profile(self) -> &'static ColorProfile {
        static CACHE: OnceLock<Vec<ColorProfile>> = OnceLock::new();
        let all = CACHE.get_or_init(|| {
            Standard::ALL
                .iter()
                .map(|s| ColorProfile::new_from_slice(s.compact_icc()).expect("bundled ICC parses"))
                .collect()
        });
        &all[Standard::ALL.iter().position(|s| *s == self).unwrap()]
    }
}

/// What the source's profile turned out to be.
#[derive(Debug, Clone, PartialEq)]
pub enum SourceProfile {
    /// No profile in the file. Treated as sRGB, as every viewer does.
    Untagged,
    /// Numerically equivalent to a standard space.
    Standard(Standard),
    /// Valid but not one we recognize (custom/camera/LUT profile).
    Other {
        description: String,
        /// Set when its tone curve does not suit an 8-bit SDR JPEG.
        curve: Option<UnsuitedCurve>,
    },
    /// Present but unparseable, or not matching the pixel layout.
    Unusable { reason: String },
}

/// A tone curve that does not suit an 8-bit SDR JPEG (decisions.md #20).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnsuitedCurve {
    /// Linear (gamma ≈ 1): 8 bits leave too few levels for the shadows.
    Linear,
    /// PQ or HLG: SDR viewers show it with wrong brightness and contrast.
    Hdr,
}

/// Effective gamma at mid code (`ln(Y(0.5)) / ln(0.5)`) below which a tone
/// curve counts as linear and above which as HDR. Gamma-encoded SDR curves
/// lie between: ProPhoto 1.8, Rec.709 1.9, sRGB 2.2, L* 2.4, DCI 2.6; HLG
/// gives 3.6 and PQ 6.8.
const LINEAR_MAX_GAMMA: f64 = 1.3;
const HDR_MIN_GAMMA: f64 = 3.0;

/// Classify a profile's transfer by its `cicp` tag, else by its tone curves.
fn unsuited_curve(p: &ColorProfile) -> Option<UnsuitedCurve> {
    use moxcms::TransferCharacteristics as T;
    // `cicp` describes RGB data only (ICC v4.4); readers that understand it
    // ignore the curves, so a stated transfer decides.
    if p.color_space == DataColorSpace::Rgb {
        match p.cicp.as_ref().map(|c| c.transfer_characteristics) {
            Some(T::Linear) => return Some(UnsuitedCurve::Linear),
            Some(T::Smpte2084 | T::Hlg) => return Some(UnsuitedCurve::Hdr),
            None | Some(T::Unspecified | T::Reserved) => {}
            Some(_) => return None,
        }
    }
    // LUT-based profiles are converted through their LUTs; any curves
    // next to them say little about the data.
    if p.lut_a_to_b_perceptual.is_some() || p.lut_a_to_b_colorimetric.is_some() {
        return None;
    }
    let trcs: &[&Option<ToneReprCurve>] = match p.color_space {
        DataColorSpace::Gray => &[&p.gray_trc],
        DataColorSpace::Rgb => &[&p.red_trc, &p.green_trc, &p.blue_trc],
        _ => return None,
    };
    for curve in trcs
        .iter()
        .filter_map(|t| t.as_ref())
        .filter_map(Curve::from_trc)
    {
        let mid = curve.eval(0.5);
        if !(mid > 0.0 && mid < 1.0) {
            continue;
        }
        let gamma = mid.ln() / 0.5f64.ln();
        if gamma < LINEAR_MAX_GAMMA {
            return Some(UnsuitedCurve::Linear);
        }
        if gamma > HDR_MIN_GAMMA {
            return Some(UnsuitedCurve::Hdr);
        }
    }
    None
}

fn color_space_name(c: DataColorSpace) -> String {
    match c {
        DataColorSpace::Rgb => "RGB".into(),
        DataColorSpace::Gray => "grayscale".into(),
        DataColorSpace::Cmyk => "CMYK".into(),
        DataColorSpace::Xyz => "XYZ".into(),
        other => format!("{other:?}"),
    }
}

/// Maximum code-value deviation (0–1 units, ≈ 0.26/255) after converting
/// any probe color from a candidate profile to a standard one, for the
/// candidate to count as that standard space. Real vendor profiles
/// (1024-point sRGB curves, Adobe's own profiles) are far inside this bound;
/// different spaces and subtly altered profiles are outside.
pub const TRC_TOLERANCE: f64 = 1.0e-3;
/// Maximum color difference (CIELAB ΔE76, D50) between what two profiles
/// display for any probe color. Measured: Lightroom's "sRGB IEC61966-2.1"
/// vs the compact sRGB 0.034; moxcms' sRGB/Adobe RGB/P3 vs compact ≤ 0.051;
/// an adversarially shifted sRGB matrix (pure green shown as 21,255,1) 0.76;
/// Adobe RGB vs sRGB 50. A just-noticeable difference is ~1–2.3.
pub const MAX_DELTA_E: f64 = 0.2;

/// Identify an ICC profile by evaluating what it does (tone curves and
/// primaries in f64), not by its name.
pub fn identify(icc: &[u8], channels: u8) -> SourceProfile {
    let profile = match ColorProfile::new_from_slice(icc) {
        Ok(p) => p,
        Err(e) => {
            return SourceProfile::Unusable {
                reason: format!("invalid ICC profile ({e})"),
            };
        }
    };
    let profile_gray = profile.color_space == DataColorSpace::Gray;
    let profile_rgb = profile.color_space == DataColorSpace::Rgb;
    if (channels == 1 && !profile_gray) || (channels == 3 && !profile_rgb) {
        return SourceProfile::Unusable {
            reason: format!(
                "the embedded ICC profile is for {} data but the image is {}, so the profile was ignored",
                color_space_name(profile.color_space),
                if channels == 1 { "grayscale" } else { "RGB" }
            ),
        };
    }
    if let Some(shaper) = Shaper::from_profile(&profile) {
        for std in Standard::ALL {
            if std.is_gray() == (channels == 1) && shaper.equivalent(std.shaper()) {
                return SourceProfile::Standard(std);
            }
        }
    }
    SourceProfile::Other {
        description: describe(&profile),
        curve: unsuited_curve(&profile),
    }
}

fn describe(p: &ColorProfile) -> String {
    let text = match &p.description {
        Some(moxcms::ProfileText::PlainString(s)) => s.clone(),
        Some(moxcms::ProfileText::Description(d)) => d.ascii_string.clone(),
        Some(moxcms::ProfileText::Localizable(l)) => {
            l.first().map(|s| s.value.clone()).unwrap_or_default()
        }
        None => String::new(),
    };
    let text: String = text
        .trim_matches(char::from(0))
        .trim()
        .chars()
        .take(64)
        .collect();
    if text.is_empty() {
        "custom ICC profile".into()
    } else {
        text
    }
}

/// An ICC tone reproduction curve, evaluated in f64.
#[derive(Debug, Clone)]
enum Curve {
    Gamma(f64),
    Table(Vec<f64>),
    /// ICC parametric function type 4 (superset of types 0–3).
    Param {
        g: f64,
        a: f64,
        b: f64,
        c: f64,
        d: f64,
        e: f64,
        f: f64,
    },
}

impl Curve {
    fn from_trc(trc: &ToneReprCurve) -> Option<Curve> {
        Some(match trc {
            ToneReprCurve::Lut(v) if v.is_empty() => Curve::Gamma(1.0),
            ToneReprCurve::Lut(v) if v.len() == 1 => Curve::Gamma(f64::from(v[0]) / 256.0),
            ToneReprCurve::Lut(v) => {
                Curve::Table(v.iter().map(|&x| f64::from(x) / 65535.0).collect())
            }
            ToneReprCurve::Parametric(p) => {
                let p: Vec<f64> = p.iter().map(|&x| f64::from(x)).collect();
                match p.len() {
                    1 => Curve::Gamma(p[0]),
                    // Y = (aX+b)^g for X >= -b/a, else 0
                    3 => Curve::Param {
                        g: p[0],
                        a: p[1],
                        b: p[2],
                        c: 0.0,
                        d: -p[2] / p[1],
                        e: 0.0,
                        f: 0.0,
                    },
                    // Y = (aX+b)^g + c for X >= -b/a, else c
                    4 => Curve::Param {
                        g: p[0],
                        a: p[1],
                        b: p[2],
                        c: 0.0,
                        d: -p[2] / p[1],
                        e: p[3],
                        f: p[3],
                    },
                    // Y = (aX+b)^g for X >= d, else cX
                    5 => Curve::Param {
                        g: p[0],
                        a: p[1],
                        b: p[2],
                        c: p[3],
                        d: p[4],
                        e: 0.0,
                        f: 0.0,
                    },
                    7 => Curve::Param {
                        g: p[0],
                        a: p[1],
                        b: p[2],
                        c: p[3],
                        d: p[4],
                        e: p[5],
                        f: p[6],
                    },
                    _ => return None,
                }
            }
        })
    }

    /// Code value (0–1) → linear (0–1).
    fn eval(&self, x: f64) -> f64 {
        let x = x.clamp(0.0, 1.0);
        match self {
            Curve::Gamma(g) => x.powf(*g),
            Curve::Table(t) => {
                let pos = x * (t.len() - 1) as f64;
                let i = (pos.floor() as usize).min(t.len() - 2);
                let frac = pos - i as f64;
                t[i] + (t[i + 1] - t[i]) * frac
            }
            Curve::Param {
                g,
                a,
                b,
                c,
                d,
                e,
                f,
            } => {
                if x >= *d {
                    (a * x + b).max(0.0).powf(*g) + e
                } else {
                    c * x + f
                }
            }
        }
    }

    /// Linear → code value, by bisection (curves are monotonic).
    fn invert(&self, y: f64) -> f64 {
        let (mut lo, mut hi) = (0.0f64, 1.0f64);
        for _ in 0..60 {
            let mid = 0.5 * (lo + hi);
            if self.eval(mid) < y {
                lo = mid
            } else {
                hi = mid
            }
        }
        0.5 * (lo + hi)
    }
}

/// A matrix/TRC ("shaper") profile: linear RGB → PCS XYZ (D50).
#[derive(Debug, Clone)]
struct Shaper {
    curves: Vec<Curve>,
    /// Rows: X, Y, Z; columns: R, G, B. Empty for gray.
    matrix: Option<[[f64; 3]; 3]>,
}

impl Shaper {
    fn from_profile(p: &ColorProfile) -> Option<Shaper> {
        let has_luts = p.lut_a_to_b_perceptual.is_some() || p.lut_a_to_b_colorimetric.is_some();
        if has_luts {
            return None; // CMMs prefer the LUTs; we do not evaluate those ourselves.
        }
        // A `cicp` tag (ICC v4.4) overrides the curves for readers that
        // understand it, and the matrix/TRC is only a fallback. Only the
        // plain SDR sRGB-curve case (what sRGB and Display P3 profiles
        // carry) is evaluated here; anything else (PQ, HLG, ...) is never
        // "equivalent" to a standard profile and converts via the CMM.
        // A non-XYZ PCS likewise.
        let cicp_ok = p.cicp.as_ref().is_none_or(|c| {
            c.transfer_characteristics == moxcms::TransferCharacteristics::Srgb
                && matches!(
                    c.color_primaries,
                    moxcms::CicpColorPrimaries::Bt709 | moxcms::CicpColorPrimaries::Smpte432
                )
        });
        if !cicp_ok || p.pcs != DataColorSpace::Xyz {
            return None;
        }
        match p.color_space {
            DataColorSpace::Gray => Some(Shaper {
                curves: vec![Curve::from_trc(p.gray_trc.as_ref()?)?],
                matrix: None,
            }),
            DataColorSpace::Rgb if p.is_matrix_shaper() => {
                let curves = vec![
                    Curve::from_trc(p.red_trc.as_ref()?)?,
                    Curve::from_trc(p.green_trc.as_ref()?)?,
                    Curve::from_trc(p.blue_trc.as_ref()?)?,
                ];
                let (r, g, b) = (p.red_colorant, p.green_colorant, p.blue_colorant);
                let matrix = [[r.x, g.x, b.x], [r.y, g.y, b.y], [r.z, g.z, b.z]];
                Some(Shaper {
                    curves,
                    matrix: Some(matrix),
                })
            }
            _ => None,
        }
    }

    /// Code values at which to compare: a uniform grid plus every
    /// breakpoint of sampled (table) curves, where errors hide between grid
    /// points.
    fn probe_codes(&self) -> Vec<f64> {
        let mut v: Vec<f64> = (0..=1024).map(|i| f64::from(i) / 1024.0).collect();
        for c in &self.curves {
            if let Curve::Table(t) = c {
                let n = (t.len() - 1) as f64;
                v.extend((0..t.len()).map(|i| i as f64 / n));
            }
        }
        v
    }

    /// PCS XYZ (D50) of a code value triple.
    fn xyz(&self, rgb: [f64; 3]) -> [f64; 3] {
        let m = self.matrix.expect("RGB shaper");
        let lin = [0, 1, 2].map(|i| self.curves[i].eval(rgb[i]));
        [0, 1, 2].map(|i| (0..3).map(|k| m[i][k] * lin[k]).sum())
    }

    /// Equivalent if (a) the tone curves agree on the neutral axis within
    /// [`TRC_TOLERANCE`] in code space, at every probe including all table
    /// breakpoints, and (b) every probe color displays within
    /// [`MAX_DELTA_E`] (CIELAB ΔE76, D50) under both profiles. Comparing
    /// colors perceptually, not in code space, avoids false mismatches near
    /// zero where pure-gamma curves have unbounded slope.
    fn equivalent(&self, other: &Shaper) -> bool {
        if self.curves.len() != other.curves.len() {
            return false;
        }
        let codes = self.probe_codes();
        // (a) Tone curves, channel by channel.
        for (mine, theirs) in self.curves.iter().zip(&other.curves) {
            if !codes
                .iter()
                .all(|&x| (theirs.invert(mine.eval(x)) - x).abs() <= TRC_TOLERANCE)
            {
                return false;
            }
        }
        if self.matrix.is_none() || other.matrix.is_none() {
            return self.matrix.is_none() && other.matrix.is_none();
        }
        // (b) Displayed color, over per-channel ramps and a 9×9×9 cube.
        let mut colors: Vec<[f64; 3]> = codes
            .iter()
            .step_by(8)
            .flat_map(|&x| [[x, 0.0, 0.0], [0.0, x, 0.0], [0.0, 0.0, x]])
            .collect();
        for r in 0..=8 {
            for g in 0..=8 {
                for b in 0..=8 {
                    colors.push([r, g, b].map(|v| f64::from(v) / 8.0));
                }
            }
        }
        colors
            .iter()
            .all(|&rgb| delta_e76(lab_d50(self.xyz(rgb)), lab_d50(other.xyz(rgb))) <= MAX_DELTA_E)
    }
}

fn lab_d50(xyz: [f64; 3]) -> [f64; 3] {
    const WHITE: [f64; 3] = [0.9642, 1.0, 0.8249];
    let f = |t: f64| {
        if t > 216.0 / 24389.0 {
            t.cbrt()
        } else {
            (24389.0 / 27.0 * t + 16.0) / 116.0
        }
    };
    let (fx, fy, fz) = (
        f(xyz[0] / WHITE[0]),
        f(xyz[1] / WHITE[1]),
        f(xyz[2] / WHITE[2]),
    );
    [116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)]
}

fn delta_e76(a: [f64; 3], b: [f64; 3]) -> f64 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}

impl Standard {
    fn shaper(self) -> &'static Shaper {
        static CACHE: OnceLock<Vec<Shaper>> = OnceLock::new();
        let all = CACHE.get_or_init(|| {
            Standard::ALL
                .iter()
                .map(|s| {
                    Shaper::from_profile(s.profile()).expect("bundled profiles are matrix/TRC")
                })
                .collect()
        });
        &all[Standard::ALL.iter().position(|s| *s == self).unwrap()]
    }
}

fn invert3(m: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let det = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    let inv = 1.0 / det;
    [
        [
            (m[1][1] * m[2][2] - m[1][2] * m[2][1]) * inv,
            (m[0][2] * m[2][1] - m[0][1] * m[2][2]) * inv,
            (m[0][1] * m[1][2] - m[0][2] * m[1][1]) * inv,
        ],
        [
            (m[1][2] * m[2][0] - m[1][0] * m[2][2]) * inv,
            (m[0][0] * m[2][2] - m[0][2] * m[2][0]) * inv,
            (m[0][2] * m[1][0] - m[0][0] * m[1][2]) * inv,
        ],
        [
            (m[1][0] * m[2][1] - m[1][1] * m[2][0]) * inv,
            (m[0][1] * m[2][0] - m[0][0] * m[2][1]) * inv,
            (m[0][0] * m[1][1] - m[0][1] * m[1][0]) * inv,
        ],
    ]
}

fn mul3(a: &[[f64; 3]; 3], b: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut out = [[0.0; 3]; 3];
    for (i, row) in out.iter_mut().enumerate() {
        for (j, v) in row.iter_mut().enumerate() {
            *v = (0..3).map(|k| a[i][k] * b[k][j]).sum();
        }
    }
    out
}

/// The outcome of the color stage, for the report and the metadata stage.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorOutcome {
    /// What the source was, e.g. "sRGB (embedded profile)", "untagged (assumed sRGB)".
    pub source: String,
    /// What the output is, e.g. "sRGB", "Display P3", "custom: Foo".
    pub output: String,
    /// The pixels were converted to sRGB.
    pub converted_to_srgb: bool,
    /// Label for the embedded profile ("sRGB (compact)", "original profile"), if any.
    pub embedded_profile: Option<String>,
    #[serde(skip)]
    pub icc: Option<Vec<u8>>,
    /// The output's standard space, when it is one (untagged counts as sRGB).
    #[serde(skip)]
    pub output_standard: Option<Standard>,
    pub warnings: Vec<String>,
}

/// Run the color stage: identify, optionally convert, choose the profile to embed.
pub fn apply(
    image: &mut DecodedImage,
    handling: ColorHandling,
    metadata: &MetadataSettings,
) -> Result<ColorOutcome> {
    let outcome = decide(
        image.metadata.icc.as_deref(),
        image.channels,
        image.info.bits_per_sample,
        handling,
        metadata,
    );
    if outcome.converted_to_srgb {
        let icc = image
            .metadata
            .icc
            .clone()
            .expect("non-sRGB implies a profile");
        convert_to_srgb(image, &icc)?;
    }
    Ok(outcome)
}

/// The decisions of [`apply`] without touching pixels: what the source is,
/// whether its pixels are converted to sRGB (`converted_to_srgb`), and which
/// profile the JPEG carries. `source_bits` is the source's bit depth (8 or
/// 16), before any conversion.
pub fn decide(
    source_icc: Option<&[u8]>,
    channels: u8,
    source_bits: u8,
    handling: ColorHandling,
    metadata: &MetadataSettings,
) -> ColorOutcome {
    let profile = match source_icc {
        None => SourceProfile::Untagged,
        Some(icc) => identify(icc, channels),
    };
    let mut warnings = Vec::new();

    let srgb_like = if channels == 1 {
        Standard::GraySrgb
    } else {
        Standard::Srgb
    };
    let (source_label, is_srgb) = match &profile {
        SourceProfile::Untagged => ("no profile (treated as sRGB)".to_string(), true),
        SourceProfile::Standard(s) => (format!("{} (embedded profile)", s.name()), *s == srgb_like),
        SourceProfile::Other { description, .. } => {
            (format!("{description} (embedded profile)"), false)
        }
        SourceProfile::Unusable { reason } => {
            warnings.push(format!(
                "{reason}; the image is treated as {}",
                if channels == 1 {
                    "gray with the sRGB curve"
                } else {
                    "sRGB"
                }
            ));
            let label = if channels == 1 {
                "unusable profile (treated as gray with the sRGB curve)"
            } else {
                "unusable profile (treated as sRGB)"
            };
            (label.to_string(), true)
        }
    };

    let convert = handling == ColorHandling::ConvertToSrgb && !is_srgb;
    if let SourceProfile::Other {
        curve: Some(curve), ..
    } = &profile
    {
        let warning = match curve {
            // 8-bit linear data is banded already; converting cannot help,
            // and a 16-bit linear export helps only when converted.
            UnsuitedCurve::Linear if source_bits < 16 && convert => Some(
                "the color profile has a linear tone curve, and 8-bit linear data shows banding in the shadows; export 16-bit, or with sRGB or another gamma-encoded output profile",
            ),
            UnsuitedCurve::Linear if source_bits < 16 => Some(
                "the color profile has a linear tone curve, and 8-bit linear data shows banding in the shadows; export with sRGB or another gamma-encoded output profile",
            ),
            UnsuitedCurve::Linear if !convert => Some(
                "the color profile has a linear tone curve, which shows as banding in the shadows of an 8-bit JPEG; export with sRGB or another gamma-encoded output profile, or choose Convert to sRGB",
            ),
            // Converting a 16-bit source fixes it: sRGB is gamma-encoded.
            UnsuitedCurve::Linear => None,
            // Converting maps it like an SDR curve, without tone mapping.
            UnsuitedCurve::Hdr if convert => Some(
                "the color profile has an HDR tone curve (PQ or HLG); it was converted to sRGB without tone mapping, so it looks too dark; export with an SDR output profile (e.g. sRGB)",
            ),
            UnsuitedCurve::Hdr => Some(
                "the color profile has an HDR tone curve (PQ or HLG), which most viewers show with wrong brightness and contrast in a JPEG; export with an SDR output profile (e.g. sRGB)",
            ),
        };
        warnings.extend(warning.map(String::from));
    }

    // Convert when asked and the source is not already sRGB.
    if convert {
        let icc = metadata.icc.then(|| srgb_like.compact_icc().to_vec());
        return ColorOutcome {
            source: source_label,
            output: srgb_like.name().into(),
            converted_to_srgb: true,
            embedded_profile: icc
                .as_ref()
                .map(|_| format!("{} (compact)", srgb_like.name())),
            icc,
            output_standard: Some(srgb_like),
            warnings,
        };
    }

    // Preserve: keep code values, carry the profile.
    let output_standard = match &profile {
        SourceProfile::Untagged | SourceProfile::Unusable { .. } => Some(srgb_like),
        SourceProfile::Standard(s) => Some(*s),
        SourceProfile::Other { .. } => None,
    };
    let (output, icc, embedded) = match &profile {
        SourceProfile::Untagged | SourceProfile::Unusable { .. } => {
            (srgb_like.name().to_string(), None, None)
        }
        SourceProfile::Standard(s) if *s == srgb_like => {
            if metadata.icc {
                (
                    s.name().to_string(),
                    Some(s.compact_icc().to_vec()),
                    Some(format!("{} (compact)", s.name())),
                )
            } else {
                (s.name().to_string(), None, None)
            }
        }
        SourceProfile::Standard(s) => {
            if !metadata.icc {
                warnings.push(format!(
                    "{} images need their color profile; it was embedded although profiles are switched off",
                    s.name()
                ));
            }
            (
                s.name().to_string(),
                Some(s.compact_icc().to_vec()),
                Some(format!("{} (compact)", s.name())),
            )
        }
        SourceProfile::Other { description, .. } => {
            if !metadata.icc {
                warnings.push(
                    "the image is not sRGB and needs its color profile; it was embedded although profiles are switched off"
                        .into(),
                );
            }
            (
                description.clone(),
                source_icc.map(<[u8]>::to_vec),
                Some("original profile".to_string()),
            )
        }
    };
    ColorOutcome {
        source: source_label,
        output,
        converted_to_srgb: false,
        embedded_profile: embedded,
        icc,
        output_standard,
        warnings,
    }
}

impl ColorOutcome {
    /// The JPEG's code values are sRGB (or gray with the sRGB curve), so a
    /// browser shows them correctly without a profile.
    pub fn is_srgb(&self) -> bool {
        self.converted_to_srgb
            || matches!(
                self.output_standard,
                Some(Standard::Srgb | Standard::GraySrgb)
            )
    }
}

/// Convert code values from the profile's space to sRGB (gray to gray),
/// producing 16-bit samples. Matrix/TRC profiles are converted exactly in
/// f32/f64 (relative colorimetric, per-channel clipping of out-of-gamut
/// colors); LUT-based profiles go through moxcms (perceptual intent).
fn convert_to_srgb(image: &mut DecodedImage, icc: &[u8]) -> Result<()> {
    let converter = SrgbConverter::new(icc, image.channels, image.samples.bits())?;
    // Convert in place: 16-bit samples are overwritten (no second
    // full-size buffer); 8-bit ones are widened first, keeping their codes.
    let mut buf = match std::mem::replace(&mut image.samples, Samples::U16(Vec::new())) {
        Samples::U16(v) => v,
        Samples::U8(v) => {
            let mut w: Vec<u16> = Vec::new();
            w.try_reserve_exact(v.len())
                .map_err(|_| Error::OutOfMemory("color conversion buffer".into()))?;
            w.extend(v.iter().map(|&c| u16::from(c)));
            w
        }
    };
    converter.convert(&mut buf)?;
    image.samples = Samples::U16(buf);
    Ok(())
}

/// The sRGB conversion of [`apply`], reusable on any number of buffers
/// (the comparison view converts display crops with it, so the original is
/// shown exactly as the batch would convert it).
pub struct SrgbConverter {
    levels: u32,
    kind: ConverterKind,
}

enum ConverterKind {
    /// Per-channel linearization tables for the input bit depth, and the
    /// linear source → linear sRGB matrix (None for gray).
    Shaper {
        luts: Vec<Vec<f32>>,
        matrix: Option<[[f32; 3]; 3]>,
    },
    Cmm(Arc<moxcms::TransformF32Executor>),
}

impl SrgbConverter {
    /// A converter from `icc` (for `channels` = 1 or 3 samples of `bits`
    /// = 8 or 16) to sRGB.
    pub fn new(icc: &[u8], channels: u8, bits: u8) -> Result<SrgbConverter> {
        let src = ColorProfile::new_from_slice(icc).map_err(|e| {
            Error::UnsupportedColor(format!("cannot read the ICC profile for conversion ({e})"))
        })?;
        let gray = channels == 1;
        let levels: u32 = if bits == 16 { 65536 } else { 256 };
        let kind = match Shaper::from_profile(&src) {
            Some(shaper) => {
                let luts = shaper
                    .curves
                    .iter()
                    .map(|c| {
                        (0..levels)
                            .map(|i| c.eval(f64::from(i) / f64::from(levels - 1)) as f32)
                            .collect()
                    })
                    .collect();
                let matrix = shaper.matrix.map(|m| {
                    let srgb = Standard::Srgb.shaper().matrix.expect("sRGB is RGB");
                    mul3(&invert3(&srgb), &m).map(|row| row.map(|v| v as f32))
                });
                ConverterKind::Shaper { luts, matrix }
            }
            None => {
                let dst = if gray {
                    Standard::GraySrgb.profile()
                } else {
                    Standard::Srgb.profile()
                };
                let layout = if gray { Layout::Gray } else { Layout::Rgb };
                let options = TransformOptions {
                    rendering_intent: RenderingIntent::Perceptual,
                    prefer_fixed_point: false,
                    ..TransformOptions::default()
                };
                let t: Arc<moxcms::TransformF32Executor> = src
                    .create_transform_f32(layout, dst, layout, options)
                    .map_err(|e| {
                        Error::UnsupportedColor(format!(
                            "cannot convert this profile to sRGB ({e})"
                        ))
                    })?;
                ConverterKind::Cmm(t)
            }
        };
        if let ConverterKind::Shaper { matrix, .. } = &kind
            && matrix.is_none() != gray
        {
            return Err(Error::UnsupportedColor(
                "the ICC profile does not match the image's channels".into(),
            ));
        }
        Ok(SrgbConverter { levels, kind })
    }

    /// Convert code values (0..2^bits, interleaved) in place to 16-bit sRGB
    /// code values.
    pub fn convert(&self, buf: &mut [u16]) -> Result<()> {
        let max = (self.levels - 1) as u16;
        match &self.kind {
            ConverterKind::Shaper { luts, matrix } => {
                let enc = srgb_encoder();
                let lut = |c: usize, v: u16| luts[c][usize::from(v.min(max))];
                match matrix {
                    None => {
                        for v in buf.iter_mut() {
                            *v = enc.encode(lut(0, *v));
                        }
                    }
                    Some(t) => {
                        for px in buf.as_chunks_mut::<3>().0 {
                            let r = lut(0, px[0]);
                            let g = lut(1, px[1]);
                            let b = lut(2, px[2]);
                            for (out, row) in px.iter_mut().zip(t) {
                                *out = enc.encode(row[0] * r + row[1] * g + row[2] * b);
                            }
                        }
                    }
                }
            }
            ConverterKind::Cmm(transform) => {
                let scale = f32::from(max);
                const CHUNK: usize = 3 * 65536;
                let total = buf.len();
                let mut fin = vec![0f32; CHUNK.min(total)];
                let mut fout = vec![0f32; CHUNK.min(total)];
                for part in buf.chunks_mut(CHUNK) {
                    let n = part.len();
                    fin[..n]
                        .iter_mut()
                        .zip(part.iter())
                        .for_each(|(d, s)| *d = f32::from(*s) / scale);
                    transform
                        .transform(&fin[..n], &mut fout[..n])
                        .map_err(|e| {
                            Error::UnsupportedColor(format!("color conversion failed ({e})"))
                        })?;
                    part.iter_mut()
                        .zip(&fout[..n])
                        .for_each(|(d, v)| *d = (v.clamp(0.0, 1.0) * 65535.0).round() as u16);
                }
            }
        }
        Ok(())
    }
}

/// `(linear_to_srgb(lin.clamp(0, 1)) * 65535).round()`, the reference
/// definition of a 16-bit sRGB code value.
fn srgb16_reference(lin: f32) -> u16 {
    (linear_to_srgb(f64::from(lin.clamp(0.0, 1.0))) * 65535.0).round() as u16
}

/// Bit-exact, table-driven [`srgb16_reference`] (no `powf` per sample,
/// which dominated wide-gamut conversion, especially in WASM).
///
/// Below the sRGB knee the reference is linear and computed directly. Above
/// it, `first[c]` is the smallest f32 whose code is `c`; a coarse index on
/// the f32 bit pattern gives a lower bound, and a short scan over `first`
/// finds the code. Exact because the reference is monotonic in its input.
struct SrgbEncoder {
    first: Vec<f32>,
    start: Vec<u16>,
}

/// f32 bit pattern of 2^-9, just below the knee (0.0031308).
const ENC_BASE: u32 = 0x3B00_0000;
/// Coarse index: 2^16 buckets per octave (1.2 MB of u16), so the scan
/// below rarely takes more than one step.
const ENC_SHIFT: u32 = 7;
const ENC_KNEE: f64 = 0.0031308;

impl SrgbEncoder {
    fn new() -> Self {
        let mut first = vec![f32::INFINITY; 65537];
        // Codes at or below the knee are handled without the table.
        let knee_code = srgb16_reference(ENC_KNEE as f32);
        for c in u32::from(knee_code)..=65535 {
            // Analytic guess, then exact correction by single ulps.
            let y = (f64::from(c) - 0.5) / 65535.0;
            let mut x = (srgb_to_linear(y.max(0.0)) as f32).clamp(0.0, 1.0);
            while x > 0.0 && u32::from(srgb16_reference(f32::from_bits(x.to_bits() - 1))) >= c {
                x = f32::from_bits(x.to_bits() - 1);
            }
            while u32::from(srgb16_reference(x)) < c && x < 1.0 {
                x = f32::from_bits(x.to_bits() + 1);
            }
            if u32::from(srgb16_reference(x)) >= c {
                first[c as usize] = x;
            }
        }
        let buckets = ((1.0f32.to_bits() - ENC_BASE) >> ENC_SHIFT) as usize + 1;
        let start = (0..buckets)
            .map(|b| srgb16_reference(f32::from_bits(ENC_BASE + ((b as u32) << ENC_SHIFT))))
            .collect();
        Self { first, start }
    }

    #[inline]
    fn encode(&self, lin: f32) -> u16 {
        let x = lin.clamp(0.0, 1.0);
        // NaN (clamp keeps it) also goes to the reference.
        if x.is_nan() || f64::from(x) <= ENC_KNEE {
            return srgb16_reference(x);
        }
        let mut c = self.start[((x.to_bits() - ENC_BASE) >> ENC_SHIFT) as usize];
        while x >= self.first[usize::from(c) + 1] {
            c += 1;
        }
        c
    }
}

fn srgb_encoder() -> &'static SrgbEncoder {
    static ENC: OnceLock<SrgbEncoder> = OnceLock::new();
    ENC.get_or_init(SrgbEncoder::new)
}

/// sRGB EOTF (code value → linear), exact IEC 61966-2-1 form in f64.
pub fn srgb_to_linear(v: f64) -> f64 {
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

/// sRGB OETF (linear → code value).
pub fn linear_to_srgb(v: f64) -> f64 {
    if v <= 0.0031308 {
        v * 12.92
    } else {
        1.055 * v.powf(1.0 / 2.4) - 0.055
    }
}

/// Carrier lookup table for 16-bit code values.
pub fn carrier_lut16() -> &'static [f32] {
    static LUT: OnceLock<Box<[f32]>> = OnceLock::new();
    LUT.get_or_init(|| {
        (0..=65535u32)
            .map(|i| srgb_to_linear(f64::from(i) / 65535.0) as f32)
            .collect()
    })
}

/// Carrier lookup table for 8-bit code values.
pub fn carrier_lut8() -> &'static [f32] {
    static LUT: OnceLock<Box<[f32]>> = OnceLock::new();
    LUT.get_or_init(|| {
        (0..=255u32)
            .map(|i| srgb_to_linear(f64::from(i) / 255.0) as f32)
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_compact_profiles_identify_as_themselves() {
        for s in Standard::ALL {
            let ch = if s.is_gray() { 1 } else { 3 };
            assert_eq!(
                identify(s.compact_icc(), ch),
                SourceProfile::Standard(s),
                "{s:?}"
            );
        }
    }

    #[test]
    fn moxcms_builtin_profiles_are_equivalent_to_compact_ones() {
        // Independent definitions of the same spaces (moxcms constructs them
        // from published primaries and curves) must be recognized.
        let cases = [
            (ColorProfile::new_srgb(), Standard::Srgb),
            (ColorProfile::new_display_p3(), Standard::DisplayP3),
            (ColorProfile::new_adobe_rgb(), Standard::AdobeRgb),
        ];
        for (p, s) in cases {
            let bytes = p.encode().expect("encode");
            assert_eq!(identify(&bytes, 3), SourceProfile::Standard(s), "{s:?}");
        }
        // Adobe-style ProPhoto (pure gamma 1.8, what Lightroom embeds) differs
        // from the ROMM curve with its linear toe in the compact profile by up
        // to 1.5/255 in deep shadows: it must NOT be substituted.
        let adobe_style = ColorProfile::new_pro_photo_rgb().encode().unwrap();
        assert!(matches!(
            identify(&adobe_style, 3),
            SourceProfile::Other { .. }
        ));
    }

    #[test]
    fn table_srgb_encoder_matches_the_reference_exactly() {
        let enc = srgb_encoder();
        let check = |x: f32| assert_eq!(enc.encode(x), srgb16_reference(x), "{x:e}");
        // Every code boundary and its neighbors.
        for &t in enc.first.iter().filter(|t| t.is_finite()) {
            for d in [-2i64, -1, 0, 1, 2] {
                check(f32::from_bits((i64::from(t.to_bits()) + d).max(0) as u32));
            }
        }
        // Dense sweep plus edge cases.
        let mut state = 0x1234_5678_u32;
        for _ in 0..2_000_000 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            check(f32::from_bits(state % 0x3F80_0001));
        }
        for x in [
            -1.0,
            0.0,
            0.0031308,
            0.0031309,
            0.5,
            1.0,
            1.5,
            f32::NAN,
            f32::INFINITY,
        ] {
            check(x);
        }
    }

    #[test]
    fn cicp_tagged_profiles_are_never_replaced() {
        // An HDR (PQ) profile whose matrix/TRC fallback is plain Display P3:
        // readers that understand `cicp` use PQ, so it must stay as it is.
        let mut p = ColorProfile::new_display_p3();
        p.cicp = Some(moxcms::CicpProfile {
            color_primaries: moxcms::CicpColorPrimaries::Smpte432,
            transfer_characteristics: moxcms::TransferCharacteristics::Smpte2084,
            matrix_coefficients: moxcms::MatrixCoefficients::Bt709,
            full_range: true,
        });
        let bytes = p.encode().expect("encode");
        assert!(
            matches!(identify(&bytes, 3), SourceProfile::Other { .. }),
            "{:?}",
            identify(&bytes, 3)
        );
        let mut hlg = p.clone();
        if let Some(c) = hlg.cicp.as_mut() {
            c.transfer_characteristics = moxcms::TransferCharacteristics::Hlg;
        }
        assert!(matches!(
            identify(&hlg.encode().unwrap(), 3),
            SourceProfile::Other { .. }
        ));
        // The SDR sRGB-curve tag moxcms writes into Display P3 is fine.
        let mut sdr = p;
        if let Some(c) = sdr.cicp.as_mut() {
            c.transfer_characteristics = moxcms::TransferCharacteristics::Srgb;
        }
        assert_eq!(
            identify(&sdr.encode().unwrap(), 3),
            SourceProfile::Standard(Standard::DisplayP3)
        );
    }

    /// A profile with the given curve on all channels (gray or RGB) and no
    /// `cicp` tag (moxcms' built-in profiles carry an SDR one, which would
    /// decide over the curves).
    fn with_curve(mut p: ColorProfile, trc: ToneReprCurve) -> ColorProfile {
        p.cicp = None;
        if p.color_space == DataColorSpace::Gray {
            p.gray_trc = Some(trc);
        } else {
            p.red_trc = Some(trc.clone());
            p.green_trc = Some(trc.clone());
            p.blue_trc = Some(trc);
        }
        p
    }

    fn curve_of(p: &ColorProfile, channels: u8) -> Option<UnsuitedCurve> {
        match identify(&p.encode().unwrap(), channels) {
            SourceProfile::Other { curve, .. } => curve,
            SourceProfile::Standard(_) => None,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn linear_and_hdr_tone_curves_are_recognized() {
        let gamma = |g: f64| ToneReprCurve::Lut(vec![(g * 256.0).round() as u16]);
        let table = |f: fn(f64) -> f64| {
            ToneReprCurve::Lut(
                (0..4096)
                    .map(|i| (f(f64::from(i) / 4095.0) * 65535.0).round() as u16)
                    .collect(),
            )
        };
        // SMPTE ST 2084 (PQ) EOTF, normalized to 10 000 cd/m².
        fn pq(e: f64) -> f64 {
            let (m1, m2) = (0.1593017578125, 78.84375);
            let (c1, c2, c3) = (0.8359375, 18.8515625, 18.6875);
            let p = e.powf(1.0 / m2);
            ((p - c1).max(0.0) / (c2 - c3 * p)).powf(1.0 / m1)
        }
        // HLG inverse OETF (scene light).
        fn hlg(e: f64) -> f64 {
            let (a, b, c) = (0.17883277, 0.28466892, 0.55991073);
            if e <= 0.5 {
                e * e / 3.0
            } else {
                (((e - c) / a).exp() + b) / 12.0
            }
        }
        let rec2020 = ColorProfile::new_bt2020();
        let linear = |p: ColorProfile| with_curve(p, gamma(1.0));
        // darktable's linear Rec.2020 / Rec.709 / ProPhoto exports, gray too.
        assert_eq!(
            curve_of(&linear(rec2020.clone()), 3),
            Some(UnsuitedCurve::Linear)
        );
        assert_eq!(
            curve_of(&linear(ColorProfile::new_pro_photo_rgb()), 3),
            Some(UnsuitedCurve::Linear)
        );
        assert_eq!(
            curve_of(
                &with_curve(ColorProfile::new_srgb(), ToneReprCurve::Lut(vec![])),
                3
            ),
            Some(UnsuitedCurve::Linear)
        );
        let gray = ColorProfile::new_from_slice(compact::GRAY_SRGB).unwrap();
        assert_eq!(curve_of(&linear(gray), 1), Some(UnsuitedCurve::Linear));
        // PQ and HLG as sampled curves (no cicp tag) and as cicp tags.
        assert_eq!(
            curve_of(&with_curve(rec2020.clone(), table(pq)), 3),
            Some(UnsuitedCurve::Hdr)
        );
        assert_eq!(
            curve_of(&with_curve(rec2020.clone(), table(hlg)), 3),
            Some(UnsuitedCurve::Hdr)
        );
        for (t, want) in [
            (
                moxcms::TransferCharacteristics::Smpte2084,
                UnsuitedCurve::Hdr,
            ),
            (moxcms::TransferCharacteristics::Hlg, UnsuitedCurve::Hdr),
            (
                moxcms::TransferCharacteristics::Linear,
                UnsuitedCurve::Linear,
            ),
        ] {
            let mut p = ColorProfile::new_display_p3();
            p.cicp = Some(moxcms::CicpProfile {
                color_primaries: moxcms::CicpColorPrimaries::Smpte432,
                transfer_characteristics: t,
                matrix_coefficients: moxcms::MatrixCoefficients::Bt709,
                full_range: true,
            });
            assert_eq!(curve_of(&p, 3), Some(want), "{t:?}");
        }
        // An SDR `cicp` transfer decides even over linear fallback curves.
        for t in [
            moxcms::TransferCharacteristics::Bt709,
            moxcms::TransferCharacteristics::Srgb,
        ] {
            let mut p = linear(ColorProfile::new_srgb());
            p.cicp = Some(moxcms::CicpProfile {
                color_primaries: moxcms::CicpColorPrimaries::Bt709,
                transfer_characteristics: t,
                matrix_coefficients: moxcms::MatrixCoefficients::Bt709,
                full_range: true,
            });
            assert_eq!(curve_of(&p, 3), None, "{t:?}");
        }
        // Gamma-encoded SDR curves are fine, recognized or not.
        for g in [1.8, 2.2, 2.6] {
            assert_eq!(
                curve_of(&with_curve(rec2020.clone(), gamma(g)), 3),
                None,
                "{g}"
            );
        }
        assert_eq!(curve_of(&rec2020, 3), None);
        assert_eq!(curve_of(&ColorProfile::new_pro_photo_rgb(), 3), None);
        for s in Standard::ALL {
            let p = ColorProfile::new_from_slice(s.compact_icc()).unwrap();
            assert_eq!(curve_of(&p, if s.is_gray() { 1 } else { 3 }), None, "{s:?}");
        }
    }

    #[test]
    fn unsuited_curves_are_reported_and_linear_converts_exactly() {
        let linear_srgb = with_curve(ColorProfile::new_srgb(), ToneReprCurve::Lut(vec![256]))
            .encode()
            .unwrap();
        let settings = MetadataSettings::default();
        // Converting a 16-bit source to sRGB fixes it, and is exact: linear
        // 0.5 is sRGB 0.7354.
        let mut img = image(Samples::U16(vec![32768; 3]), 3, Some(&linear_srgb));
        let out = apply(&mut img, ColorHandling::ConvertToSrgb, &settings).unwrap();
        assert!(out.converted_to_srgb && out.warnings.is_empty(), "{out:?}");
        let Samples::U16(v) = &img.samples else {
            panic!()
        };
        let want = linear_to_srgb(32768.0 / 65535.0) * 65535.0;
        assert!(
            v.iter().all(|&x| (f64::from(x) - want).abs() <= 2.0),
            "{v:?} vs {want}"
        );
        // An 8-bit linear source is banded already: warned even when
        // converting, without suggesting the conversion.
        let mut img = image(Samples::U8(vec![128; 3]), 3, Some(&linear_srgb));
        let out = apply(&mut img, ColorHandling::ConvertToSrgb, &settings).unwrap();
        assert!(out.converted_to_srgb);
        assert!(
            out.warnings
                .iter()
                .any(|w| w.contains("8-bit linear data") && !w.contains("Convert to sRGB")),
            "{out:?}"
        );
        // HDR is reported either way.
        let mut pq = ColorProfile::new_bt2020();
        pq.cicp = Some(moxcms::CicpProfile {
            color_primaries: moxcms::CicpColorPrimaries::Bt2020,
            transfer_characteristics: moxcms::TransferCharacteristics::Smpte2084,
            matrix_coefficients: moxcms::MatrixCoefficients::Bt709,
            full_range: true,
        });
        let pq = pq.encode().unwrap();
        for (handling, text) in [
            (ColorHandling::Preserve, "wrong brightness and contrast"),
            (ColorHandling::ConvertToSrgb, "without tone mapping"),
        ] {
            let out = decide(Some(&pq), 3, 16, handling, &settings);
            assert!(
                out.warnings
                    .iter()
                    .any(|w| w.contains("HDR tone curve") && w.contains(text)),
                "{out:?}"
            );
        }
    }

    #[test]
    fn vendor_style_srgb_with_1024_point_curve_is_recognized() {
        // Like the classic "sRGB IEC61966-2.1" profile Lightroom embeds:
        // same primaries, sampled 1024-point TRC instead of a parametric one.
        let mut p = ColorProfile::new_srgb();
        let table: Vec<u16> = (0..1024)
            .map(|i| (srgb_to_linear(f64::from(i) / 1023.0) * 65535.0).round() as u16)
            .collect();
        p.red_trc = Some(ToneReprCurve::Lut(table.clone()));
        p.green_trc = Some(ToneReprCurve::Lut(table.clone()));
        p.blue_trc = Some(ToneReprCurve::Lut(table));
        assert_eq!(
            identify(&p.encode().unwrap(), 3),
            SourceProfile::Standard(Standard::Srgb)
        );
        // A gamma-2.2 "sRGB-ish" curve is NOT sRGB: differs by > 1/255 in shadows.
        let mut q = ColorProfile::new_srgb();
        let g = ToneReprCurve::Lut(vec![(2.2 * 256.0) as u16]);
        q.red_trc = Some(g.clone());
        q.green_trc = Some(g.clone());
        q.blue_trc = Some(g);
        assert!(matches!(
            identify(&q.encode().unwrap(), 3),
            SourceProfile::Other { .. }
        ));
    }

    #[test]
    fn prophoto_to_srgb_conversion_is_exact_for_in_gamut_colors() {
        // Take sRGB colors, express them in ProPhoto analytically, convert
        // back with our pipeline: must reproduce the sRGB code values.
        let pp = Shaper::from_profile(Standard::ProPhoto.profile()).unwrap();
        let srgb = Standard::Srgb.shaper();
        let m = mul3(
            &invert3(pp.matrix.as_ref().unwrap()),
            srgb.matrix.as_ref().unwrap(),
        );
        let colors = [
            [0.2, 0.4, 0.6],
            [0.9, 0.5, 0.1],
            [0.05, 0.05, 0.05],
            [0.5, 0.5, 0.5],
            [0.003, 0.01, 0.02],
        ];
        let mut stored = Vec::new();
        for c in colors {
            let lin = c.map(srgb_to_linear);
            for row in &m {
                let v: f64 = row.iter().zip(&lin).map(|(a, b)| a * b).sum();
                stored.push((pp.curves[0].invert(v) * 65535.0).round() as u16);
            }
        }
        let mut img = image(Samples::U16(stored), 3, Some(compact::PROPHOTO));
        apply(
            &mut img,
            ColorHandling::ConvertToSrgb,
            &MetadataSettings::default(),
        )
        .unwrap();
        let Samples::U16(v) = &img.samples else {
            panic!()
        };
        for (i, c) in colors.iter().flatten().enumerate() {
            let got = f64::from(v[i]) / 65535.0;
            // 16-bit storage of ProPhoto values limits precision to ~1e-4.
            assert!((got - c).abs() < 2e-4, "sample {i}: {got} vs {c}");
        }
    }

    #[test]
    fn subtly_altered_profiles_are_not_substituted() {
        // Review finding: shift 157/65536 of the red primary's X into green
        // (white point preserved). Pure green then shows as (21, 255, 1).
        let mut p = ColorProfile::new_from_slice(compact::SRGB).unwrap();
        let d = 157.0 / 65536.0;
        p.red_colorant.x -= d;
        p.green_colorant.x += d;
        assert!(matches!(
            identify(&p.encode().unwrap(), 3),
            SourceProfile::Other { .. }
        ));
        // A 1025-point curve with a bump of up to 3/65535 between grid
        // points (0.0029 in code space at 515/1024).
        let mut q = ColorProfile::new_srgb();
        let mut table: Vec<u16> = (0..1025)
            .map(|i| (srgb_to_linear(f64::from(i) / 1024.0) * 65535.0).round() as u16)
            .collect();
        for (k, i) in (513..=515).enumerate() {
            table[i] = table[512] + 1 + k as u16;
        }
        for trc in [&mut q.red_trc, &mut q.green_trc, &mut q.blue_trc] {
            *trc = Some(ToneReprCurve::Lut(table.clone()));
        }
        assert!(matches!(
            identify(&q.encode().unwrap(), 3),
            SourceProfile::Other { .. }
        ));
    }

    #[test]
    fn different_spaces_are_not_confused() {
        assert_ne!(
            identify(compact::ADOBE_RGB, 3),
            SourceProfile::Standard(Standard::Srgb)
        );
        assert_ne!(
            identify(compact::DISPLAY_P3, 3),
            SourceProfile::Standard(Standard::Srgb)
        );
        // Rec.2020 is not one of ours: identified as "other".
        let bt2020 = ColorProfile::new_bt2020().encode().unwrap();
        assert!(matches!(identify(&bt2020, 3), SourceProfile::Other { .. }));
    }

    #[test]
    fn garbage_and_mismatched_profiles_are_unusable() {
        assert!(matches!(
            identify(b"not an icc profile", 3),
            SourceProfile::Unusable { .. }
        ));
        assert!(matches!(
            identify(compact::SRGB, 1),
            SourceProfile::Unusable { .. }
        ));
        assert!(matches!(
            identify(compact::GRAY_SRGB, 3),
            SourceProfile::Unusable { .. }
        ));
    }

    #[test]
    fn transfer_functions_are_inverse() {
        for i in 0..=1000 {
            let v = f64::from(i) / 1000.0;
            assert!((linear_to_srgb(srgb_to_linear(v)) - v).abs() < 1e-12);
        }
        let lut = carrier_lut16();
        assert_eq!(lut.len(), 65536);
        assert_eq!(lut[0], 0.0);
        assert_eq!(lut[65535], 1.0);
        // Strictly increasing: no two 16-bit codes collapse in the carrier.
        assert!(lut.windows(2).all(|w| w[1] > w[0]));
    }

    fn image(samples: Samples, channels: u8, icc: Option<&[u8]>) -> DecodedImage {
        let n = samples.len() / channels as usize;
        let mut img = DecodedImage {
            width: n as u32,
            height: 1,
            channels,
            samples,
            orientation: 1,
            metadata: Default::default(),
            info: Default::default(),
        };
        img.metadata.icc = icc.map(<[u8]>::to_vec);
        img.info.bits_per_sample = img.samples.bits();
        img
    }

    #[test]
    fn preserve_keeps_pixels_and_embeds_compact_profile() {
        let mut img = image(
            Samples::U16(vec![100, 30000, 65535]),
            3,
            Some(compact::ADOBE_RGB),
        );
        let out = apply(
            &mut img,
            ColorHandling::Preserve,
            &MetadataSettings::default(),
        )
        .unwrap();
        assert_eq!(img.samples, Samples::U16(vec![100, 30000, 65535]));
        assert_eq!(out.output, "Adobe RGB (1998)");
        assert_eq!(out.icc.as_deref(), Some(compact::ADOBE_RGB));
        assert!(!out.converted_to_srgb);
    }

    #[test]
    fn wide_gamut_profile_is_kept_even_when_profiles_are_off() {
        let mut img = image(Samples::U16(vec![1, 2, 3]), 3, Some(compact::DISPLAY_P3));
        let settings = MetadataSettings {
            icc: false,
            ..Default::default()
        };
        let out = apply(&mut img, ColorHandling::Preserve, &settings).unwrap();
        assert!(out.icc.is_some());
        assert!(!out.warnings.is_empty());
        // But an sRGB profile may be dropped.
        let mut img = image(Samples::U16(vec![1, 2, 3]), 3, Some(compact::SRGB));
        let out = apply(&mut img, ColorHandling::Preserve, &settings).unwrap();
        assert!(out.icc.is_none());
    }

    #[test]
    fn untagged_stays_untagged() {
        let mut img = image(Samples::U8(vec![1, 2, 3]), 3, None);
        let out = apply(
            &mut img,
            ColorHandling::ConvertToSrgb,
            &MetadataSettings::default(),
        )
        .unwrap();
        assert!(out.icc.is_none());
        assert!(!out.converted_to_srgb);
        assert_eq!(img.samples, Samples::U8(vec![1, 2, 3]));
    }

    #[test]
    fn convert_to_srgb_maps_adobe_primaries_correctly() {
        // Adobe RGB pure green is outside sRGB: it must clip to sRGB green.
        // Adobe RGB mid gray stays neutral. White stays white.
        let mut img = image(
            Samples::U16(vec![0, 65535, 0, 32768, 32768, 32768, 65535, 65535, 65535]),
            3,
            Some(compact::ADOBE_RGB),
        );
        let out = apply(
            &mut img,
            ColorHandling::ConvertToSrgb,
            &MetadataSettings::default(),
        )
        .unwrap();
        assert!(out.converted_to_srgb);
        assert_eq!(out.icc.as_deref(), Some(compact::SRGB));
        let Samples::U16(v) = &img.samples else {
            panic!()
        };
        assert!(
            v[0] < 1000 && v[1] > 64000 && v[2] < 2000,
            "green {:?}",
            &v[..3]
        );
        // Neutral gray: equal channels; Adobe gamma 2.2 vs sRGB curve shifts it slightly.
        assert!(
            (i32::from(v[3]) - i32::from(v[4])).abs() < 40
                && (i32::from(v[4]) - i32::from(v[5])).abs() < 40
        );
        let expected = linear_to_srgb(0.5f64.powf(563.0 / 256.0)) * 65535.0;
        assert!(
            (f64::from(v[4]) - expected).abs() < 200.0,
            "{} vs {expected}",
            v[4]
        );
        assert!(v[6..].iter().all(|&s| s > 65400), "white {:?}", &v[6..]);
    }
}
