//! Conversion settings shared by the browser, the CLI and tests.
//!
//! The JSON form of [`Settings`] is the contract between the web UI (which
//! persists it in `localStorage`) and the WASM worker. Field names are
//! camelCase. Unknown fields are rejected so that a typo in the UI cannot
//! silently fall back to a default; missing fields take their default.

use serde::{Deserialize, Serialize};

/// Everything that influences how one image is converted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Settings {
    /// zenjpeg quality on its jpegli-derived 0–100 scale. Internally mapped to
    /// a perceptual (butteraugli-like) distance, so the same number means
    /// roughly the same visible loss on every image. It is *not* the libjpeg
    /// quality scale.
    pub quality: f32,
    pub chroma: Chroma,
    pub progressive: Progressive,
    pub effort: Effort,
    /// jpegli-style adaptive quantization. A research setting: at balanced
    /// effort above zenjpeg's raw-DCT cap (≈22 MP at 4:4:4) it has no effect.
    pub adaptive_quantization: bool,
    pub color: ColorHandling,
    pub metadata: MetadataSettings,
    pub measure: Measure,
    /// When set, search the quality that reaches this SSIMULACRA2 score with
    /// the fewest bytes (several encodes per image; `quality` is the start).
    pub target_ssimulacra2: Option<f32>,
}

/// The defaults are the web app's Balanced preset (web/src/settings/presets.ts;
/// docs/decisions.md #17): quality 87 with automatic chroma (4:4:4 there).
/// Shared vector: testdata/default-settings.json.
impl Default for Settings {
    fn default() -> Self {
        Self {
            quality: 87.0,
            chroma: Chroma::Auto,
            progressive: Progressive::Standard,
            effort: Effort::Balanced,
            adaptive_quantization: true,
            color: ColorHandling::Preserve,
            metadata: MetadataSettings::default(),
            measure: Measure::Off,
            target_ssimulacra2: None,
        }
    }
}

impl Settings {
    /// Parse settings JSON from an untrusted source (the UI, a CLI file).
    pub fn from_json(json: &str) -> Result<Self, crate::Error> {
        let s: Settings =
            serde_json::from_str(json).map_err(|e| crate::Error::InvalidSettings(e.to_string()))?;
        s.validate()?;
        Ok(s)
    }

    pub fn validate(&self) -> Result<(), crate::Error> {
        if !(self.quality.is_finite() && (1.0..=100.0).contains(&self.quality)) {
            return Err(crate::Error::InvalidSettings(format!(
                "quality must be between 1 and 100, got {}",
                self.quality
            )));
        }
        if let Some(t) = self.target_ssimulacra2
            && !(t.is_finite() && (30.0..=99.0).contains(&t))
        {
            return Err(crate::Error::InvalidSettings(format!(
                "target SSIMULACRA2 must be between 30 and 99, got {t}"
            )));
        }
        Ok(())
    }
}

/// Chroma subsampling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Chroma {
    /// Chosen from the quality setting; see [`Chroma::resolve`].
    Auto,
    #[serde(rename = "444")]
    S444,
    #[serde(rename = "422")]
    S422,
    #[serde(rename = "420")]
    S420,
}

/// Quality at and above which `Chroma::Auto` keeps full-resolution chroma.
///
/// Rationale and measurements: docs/decisions.md ("Automatic chroma
/// subsampling").
pub const AUTO_CHROMA_444_FROM_QUALITY: f32 = 85.0;

impl Chroma {
    /// The concrete subsampling used for a given quality.
    pub fn resolve(self, quality: f32) -> Chroma {
        match self {
            Chroma::Auto if quality >= AUTO_CHROMA_444_FROM_QUALITY => Chroma::S444,
            Chroma::Auto => Chroma::S420,
            other => other,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Chroma::Auto => "auto",
            Chroma::S444 => "4:4:4",
            Chroma::S422 => "4:2:2",
            Chroma::S420 => "4:2:0",
        }
    }
}

/// Scan structure of the JPEG.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Progressive {
    /// Progressive, trying 64 scan scripts and keeping the smallest.
    Search,
    /// Progressive with jpegli's scan script.
    Standard,
    /// Baseline sequential JPEG.
    Sequential,
}

/// Encoder effort: how hard the coefficient optimizer works.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Effort {
    /// Adaptive quantization only, no trellis (zenjpeg `ZenProgressive`).
    Fast,
    /// Adaptive quantization + trellis (zenjpeg `HybridProgressive`,
    /// zenjpeg's default).
    Balanced,
}
// There is deliberately no "max" effort: zenjpeg's `HybridMaxCompression`
// produced byte-identical output to `HybridProgressive` on 24 MP 4:4:4
// photos (its RDO stage needs the raw DCT under a 128 MiB cap and falls
// back to the same trellis). See docs/decisions.md #5.

/// What to do with wide-gamut sources.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ColorHandling {
    /// Keep the source color space and embed its profile. sRGB stays sRGB.
    Preserve,
    /// Convert wide-gamut sources to sRGB (relative colorimetric).
    ConvertToSrgb,
}

/// Which metadata to carry from the source into the JPEG.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct MetadataSettings {
    /// Embed an ICC profile (a compact equivalent when the source profile is
    /// a recognized standard one).
    pub icc: bool,
    /// Camera and capture EXIF: dates, camera, lens, exposure. Does not cover
    /// creator and copyright (see `copyright`).
    pub exif: bool,
    /// GPS coordinates, in EXIF *and* XMP. Also removes textual location
    /// fields (city, country, ...) from XMP and IPTC when off.
    pub location: bool,
    /// XMP packet: title, caption, keywords, rating. Creator and copyright
    /// properties follow `copyright` instead.
    pub xmp: bool,
    /// Develop settings and edit history inside XMP (Lightroom/Camera Raw
    /// `crs:*`, darktable `darktable:*`, `xmpMM:History`). Large and rarely
    /// useful in a delivery JPEG.
    pub edit_history: bool,
    /// IPTC-IIM block (legacy captions and keywords). Creator and copyright
    /// datasets follow `copyright` instead.
    pub iptc: bool,
    /// Print resolution (DPI).
    pub dpi: bool,
    /// Camera and lens serial numbers.
    pub serial_numbers: bool,
    /// Creator and copyright (EXIF Artist/Copyright, XMP `dc:creator`,
    /// `dc:rights`, `xmpRights:*`, ..., IPTC By-line, Credit, Copyright
    /// Notice, ...), across containers: kept even when `exif`, `xmp` or
    /// `iptc` is off, removed from all of them when off. The full list is in
    /// docs/metadata.md. Missing from older settings JSON: on.
    pub copyright: bool,
    /// People: names of people shown and face or other image regions in XMP
    /// (`Iptc4xmpExt:PersonInImage`, `PersonInImageWDetails`, `ImageRegion`,
    /// MWG `mwg-rs:Regions`, ACDSee `acdsee-rs:Regions`, Microsoft
    /// `MP:RegionInfo`). Only matters with
    /// `xmp` on. Missing from older settings JSON: off, like the default.
    pub people: bool,
}

impl Default for MetadataSettings {
    fn default() -> Self {
        Self {
            icc: true,
            exif: true,
            location: false,
            xmp: true,
            edit_history: false,
            iptc: true,
            dpi: true,
            serial_numbers: false,
            copyright: true,
            people: false,
        }
    }
}

/// Optional quality measurement after encoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Measure {
    Off,
    /// PSNR and SSIMULACRA2 against the source pixels.
    Full,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Cross-language contract: the web app's `defaultSettings()` is checked
    /// against the same file (web/test/unit/settings.test.ts).
    #[test]
    fn defaults_match_the_shared_vector() {
        let json = include_str!("../../../testdata/default-settings.json");
        // Same values (unknown fields are rejected) …
        assert_eq!(Settings::from_json(json).unwrap(), Settings::default());
        // … and every field is spelled out, so none hides behind a default.
        let shared: serde_json::Value = serde_json::from_str(json).unwrap();
        let ours = serde_json::to_value(Settings::default()).unwrap();
        let keys = |v: &serde_json::Value| -> Vec<String> {
            let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
            k.extend(
                v["metadata"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .map(|m| format!("metadata.{m}")),
            );
            k.sort();
            k
        };
        assert_eq!(keys(&ours), keys(&shared));
    }

    #[test]
    fn defaults_round_trip_through_json() {
        let s = Settings::default();
        let json = serde_json::to_string(&s).unwrap();
        assert_eq!(Settings::from_json(&json).unwrap(), s);
    }

    #[test]
    fn missing_fields_take_defaults() {
        let s = Settings::from_json(r#"{"quality": 80}"#).unwrap();
        assert_eq!(s.quality, 80.0);
        assert_eq!(s.effort, Effort::Balanced);
        assert!(!s.metadata.location);
    }

    /// Settings JSON from before the `copyright` switch still parses (on).
    #[test]
    fn metadata_without_copyright_keeps_it() {
        let s = Settings::from_json(
            r#"{"metadata": {"icc": true, "exif": false, "location": false, "xmp": false,
                "editHistory": false, "iptc": false, "dpi": false, "serialNumbers": false}}"#,
        )
        .unwrap();
        assert!(s.metadata.copyright && !s.metadata.exif);
        let s = Settings::from_json(r#"{"metadata": {"copyright": false}}"#).unwrap();
        assert!(!s.metadata.copyright && s.metadata.exif);
        assert!(Settings::from_json(r#"{"metadata": {"copyRight": false}}"#).is_err());
    }

    /// Settings JSON from before the `people` switch drops people (the default).
    #[test]
    fn metadata_without_people_drops_them() {
        let s = Settings::from_json(r#"{"metadata": {"xmp": true}}"#).unwrap();
        assert!(!s.metadata.people);
        let s = Settings::from_json(r#"{"metadata": {"people": true}}"#).unwrap();
        assert!(s.metadata.people);
    }

    #[test]
    fn unknown_fields_and_bad_values_are_rejected() {
        assert!(Settings::from_json(r#"{"qualty": 80}"#).is_err());
        assert!(Settings::from_json(r#"{"quality": 0}"#).is_err());
        assert!(Settings::from_json(r#"{"quality": 101}"#).is_err());
        assert!(Settings::from_json(r#"{"chroma": "411"}"#).is_err());
        assert!(Settings::from_json(r#"{"metadata": {"gps": true}}"#).is_err());
    }

    #[test]
    fn auto_chroma_follows_quality() {
        assert_eq!(Chroma::Auto.resolve(95.0), Chroma::S444);
        assert_eq!(
            Chroma::Auto.resolve(AUTO_CHROMA_444_FROM_QUALITY),
            Chroma::S444
        );
        assert_eq!(Chroma::Auto.resolve(80.0), Chroma::S420);
        assert_eq!(Chroma::S422.resolve(99.0), Chroma::S422);
    }

    #[test]
    fn chroma_json_names() {
        assert_eq!(serde_json::to_string(&Chroma::S444).unwrap(), "\"444\"");
        assert_eq!(serde_json::to_string(&Chroma::Auto).unwrap(), "\"auto\"");
    }
}
