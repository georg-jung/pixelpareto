//! Photographic metadata: reading it from the source, deciding what to keep,
//! and writing it into the JPEG.
//!
//! Policy (see docs/metadata.md for the full rationale):
//! - Metadata that describes the *photograph* (capture time, camera, lens,
//!   exposure, authorship, keywords) is carried over.
//! - Metadata that describes the *source file's storage* (strip offsets,
//!   compression, bit depth, sample layout, dimensions, thumbnails, sub-IFDs)
//!   is never copied; the JPEG's own values are written instead.
//! - Pixels are always delivered upright, so the written orientation is 1 and
//!   EXIF/XMP pixel dimensions are the output's.
//! - Location, serial numbers and edit history are separate switches and are
//!   removed from *every* container they appear in (EXIF, XMP, IPTC).
//! - Nothing is reported as preserved unless it was actually written.

pub mod exif_writer;
pub mod iptc;
pub mod jpeg_segments;
pub mod tiff_structure;
pub mod xmp;

use serde::Serialize;

use crate::settings::MetadataSettings;
pub use tiff_structure::{ByteOrder, Ifd, IfdEntry};

/// Metadata found in a source image, in raw form.
#[derive(Debug, Clone, Default)]
pub struct SourceMetadata {
    /// Byte order of the TIFF structure the entries came from.
    pub byte_order: Option<ByteOrder>,
    /// The first image directory (IFD0) of the source.
    pub ifd0: Ifd,
    /// The Exif sub-IFD (tag 0x8769), if present.
    pub exif: Option<Ifd>,
    /// The GPS sub-IFD (tag 0x8825), if present.
    pub gps: Option<Ifd>,
    /// The Interoperability sub-IFD (tag 0xA005 inside the Exif IFD).
    pub interop: Option<Ifd>,
    /// Raw XMP packet (TIFF tag 700, PNG iTXt `XML:com.adobe.xmp`).
    pub xmp: Option<Vec<u8>>,
    /// Raw IPTC-IIM records (TIFF tag 33723).
    pub iptc: Option<Vec<u8>>,
    /// Raw ICC profile (TIFF tag 34675, PNG iCCP).
    pub icc: Option<Vec<u8>>,
}

impl SourceMetadata {
    /// Parse the metadata of the first image of a TIFF file.
    ///
    /// Reads only directory structures and the referenced metadata blobs,
    /// never pixel data. Bounded: rejects absurd counts/offsets, loops between
    /// IFDs and oversized blobs with [`crate::Error::Malformed`].
    pub fn from_tiff(file: &[u8]) -> crate::Result<Self> {
        tiff_structure::read_tiff_metadata(file)
    }

    /// Parse an Exif block that is itself a TIFF structure (PNG `eXIf`,
    /// JPEG APP1 payload without the `Exif\0\0` prefix).
    pub fn from_exif_block(block: &[u8]) -> crate::Result<Self> {
        tiff_structure::read_tiff_metadata(block)
    }

    /// EXIF orientation (1–8). Missing or invalid values mean 1.
    pub fn orientation(&self) -> u16 {
        tiff_structure::orientation(&self.ifd0)
    }
}

/// Facts about the output image that metadata must agree with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputFacts {
    /// Upright output width in pixels.
    pub width: u32,
    /// Upright output height in pixels.
    pub height: u32,
    /// True when the output was converted to sRGB (then a wide-gamut
    /// `InteroperabilityIndex` "R03" / ColorSpace tag must not claim otherwise).
    pub converted_to_srgb: bool,
}

/// Metadata ready to be placed into the JPEG.
#[derive(Debug, Clone, Default)]
pub struct PreparedMetadata {
    /// TIFF structure for the APP1 Exif segment (without the `Exif\0\0` prefix).
    pub exif: Option<Vec<u8>>,
    /// XMP packet for the APP1 XMP segment (without the namespace prefix).
    /// Always <= 65502 bytes; never split into Extended XMP.
    pub xmp: Option<Vec<u8>>,
    /// IPTC-IIM records to wrap in an APP13 Photoshop 3.0 / 8BIM 0x0404 block.
    pub iptc: Option<Vec<u8>>,
    /// Print resolution to put in a JFIF APP0 segment when no Exif block is
    /// written (with Exif, it lives in IFD0 instead).
    pub jfif_density: Option<Density>,
    pub report: MetadataReport,
}

/// Print resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Density {
    pub unit: DensityUnit,
    pub x: u16,
    pub y: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DensityUnit {
    PerInch,
    PerCentimeter,
}

/// What happened to the metadata, for the UI and the CLI. Every statement
/// here must be true of the written file.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataReport {
    /// Capture time as written, e.g. `2024:06:01 18:22:05.31 +02:00`.
    pub capture_time: Option<String>,
    /// "Make Model" as written.
    pub camera: Option<String>,
    /// Lens model as written.
    pub lens: Option<String>,
    /// Human-readable labels of what was written ("EXIF", "XMP", "IPTC", "ICC: sRGB (compact)", ...).
    pub written: Vec<String>,
    /// Human-readable labels of what the source had but was deliberately not written.
    pub removed: Vec<String>,
    /// Problems worth showing to the user (e.g. "XMP larger than 64 KB: edit history dropped").
    pub warnings: Vec<String>,
    /// Source contained GPS coordinates (EXIF or XMP).
    pub source_had_location: bool,
    /// Output contains GPS coordinates.
    pub location_written: bool,
}

/// Decide what to write. Never fails because of odd source metadata: broken
/// parts are dropped and reported as warnings.
pub fn prepare(
    source: &SourceMetadata,
    settings: &MetadataSettings,
    facts: &OutputFacts,
) -> PreparedMetadata {
    let _ = (source, settings, facts);
    todo!("implemented by the metadata module")
}

/// Insert metadata segments (and the ICC profile, split into APP2 chunks)
/// right after SOI of an encoder-produced JPEG. Segment order:
/// APP0 JFIF (only without Exif) | APP1 Exif | APP1 XMP | APP2 ICC... | APP13 IPTC.
pub fn inject(jpeg: &[u8], prepared: &PreparedMetadata, icc: Option<&[u8]>) -> crate::Result<Vec<u8>> {
    jpeg_segments::inject(jpeg, prepared, icc)
}
