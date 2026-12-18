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
//!   EXIF dimensions are rewritten while XMP dimensions are removed.
//! - Location, serial numbers and edit history are separate switches and are
//!   removed from *every* container they appear in (EXIF, XMP, IPTC);
//!   so are people (names and face areas, XMP only).
//! - Creator and copyright are a switch across containers: kept even when
//!   their container's switch is off, removed from all containers when off.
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
    /// Raw IPTC-IIM records (TIFF tag 33723, or resource 0x0404 of the
    /// Photoshop image resources in tag 34377 when 33723 is absent).
    pub iptc: Option<Vec<u8>>,
    /// Raw ICC profile (TIFF tag 34675, PNG iCCP).
    pub icc: Option<Vec<u8>>,
    /// Parts of the source metadata that were damaged and ignored while
    /// parsing. Copied into [`MetadataReport::warnings`] by [`prepare`].
    pub warnings: Vec<String>,
}

impl SourceMetadata {
    /// Parse the metadata of the first image of a TIFF file.
    ///
    /// Reads only directory structures and the referenced metadata blobs,
    /// never pixel data. Bounded: a damaged header or IFD0 directory is
    /// [`crate::Error::Malformed`]; damaged entries, sub-IFDs (with loops
    /// between IFDs) and oversized blobs are dropped and listed in
    /// [`SourceMetadata::warnings`].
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
        tiff_structure::orientation(&self.ifd0, self.byte_order)
    }
}

/// Color claims that can be represented in Exif and its XMP mirror.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputColorSpace {
    Srgb,
    AdobeRgb,
    Other,
}

impl OutputColorSpace {
    fn exif_code(self) -> u16 {
        match self {
            Self::Srgb => 1,
            Self::AdobeRgb | Self::Other => 0xFFFF,
        }
    }
}

/// Facts about the output image that metadata must agree with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputFacts {
    /// Upright output width in pixels.
    pub width: u32,
    /// Upright output height in pixels.
    pub height: u32,
    pub color_space: OutputColorSpace,
    /// Orientation 5–8 exchanges the print resolution axes.
    pub axes_swapped: bool,
    /// Single-component (grayscale) JPEG.
    pub grayscale: bool,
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
    let mut p = PreparedMetadata::default();
    let mut written = Labels::default();
    let mut removed = Labels::default();
    let mut warnings = source.warnings.clone();
    let mut location_written = false;
    let mut copyright_found = false;
    let mut copyright_written = false;

    // EXIF. With `exif` off but `copyright` on, a block with just Artist and
    // Copyright (and the structure every block gets).
    let exif_had_gps = exif_writer::gps_has_coordinates(source.gps.as_ref());
    let exif_had_copyright = exif_writer::source_has_copyright(source);
    copyright_found |= exif_had_copyright;
    if settings.exif || (settings.copyright && exif_had_copyright) {
        let built = exif_writer::build(source, settings, facts);
        warnings.extend(built.warnings);
        copyright_written |= built.copyright_written;
        if let Some(tiff) = built.tiff {
            p.exif = Some(tiff);
            // "EXIF" means more than creator, copyright and structure.
            if built.exif_written {
                written.add("EXIF");
            }
            if built.resolution_written {
                written.add(LABEL_DPI);
            }
            p.report.capture_time = built.capture_time;
            p.report.camera = built.camera;
            p.report.lens = built.lens;
            location_written |= built.gps_written;
        }
        if built.maker_note_removed {
            removed.add("Maker notes");
        }
        if built.serials_removed {
            removed.add(LABEL_SERIALS);
        }
    }
    if !settings.exif && source_has_exif(source) {
        removed.add("EXIF");
    }

    // Print resolution without an Exif block goes into JFIF.
    if let Some(mut density) = exif_writer::source_density(source) {
        if !settings.dpi {
            removed.add(LABEL_DPI);
        } else if p.exif.is_none() {
            if facts.axes_swapped {
                std::mem::swap(&mut density.x, &mut density.y);
            }
            p.jfif_density = Some(density);
            written.add(LABEL_DPI);
        }
    }

    // XMP.
    let mut xmp_had_gps = false;
    if let Some(raw) = &source.xmp {
        let policy = xmp::XmpPolicy {
            xmp: settings.xmp,
            copyright: settings.copyright,
            exif: settings.exif,
            location: settings.location,
            serial_numbers: settings.serial_numbers,
            edit_history: settings.edit_history,
            dpi: settings.dpi,
            people: settings.people,
            color_space: facts.color_space,
            axes_swapped: facts.axes_swapped,
        };
        // With `xmp` and `copyright` off, this only tells whether the source
        // had a location or copyright; nothing is written.
        let r = xmp::filter(raw, &policy);
        xmp_had_gps = r.found.gps;
        copyright_found |= r.found.copyright;
        if settings.xmp || settings.copyright {
            warnings.extend(r.warnings);
        }
        if let Some(packet) = r.packet {
            p.xmp = Some(packet);
            location_written |= r.gps_written;
            copyright_written |= r.copyright_written;
            if r.other_written {
                written.add("XMP");
            }
        }
        // Also when filtering left no packet to write.
        if settings.xmp {
            if r.removed.location_names {
                removed.add(LABEL_LOCATION_NAMES);
            }
            if r.removed.serials {
                removed.add(LABEL_SERIALS);
            }
            if r.removed.history {
                removed.add("Edit history");
            }
            if r.removed.people {
                removed.add("People tags");
            }
        }
        // Unparsable XMP counts as content the switch would have dropped.
        if !settings.xmp && (r.found.other || !r.parsed) {
            removed.add("XMP");
        }
    }

    // IPTC.
    if let Some(iim) = &source.iptc {
        let policy = iptc::IptcPolicy {
            iptc: settings.iptc,
            location: settings.location,
            copyright: settings.copyright,
        };
        match iptc::filter(iim, &policy) {
            Ok(f) => {
                copyright_found |= f.had_copyright;
                if !settings.iptc && f.had_other {
                    removed.add("IPTC");
                }
                if settings.iptc && f.removed_preview {
                    removed.add("IPTC preview");
                }
                if settings.iptc && f.removed_location {
                    removed.add(LABEL_LOCATION_NAMES);
                }
                match f.records {
                    Some(r) if r.len() + iptc::APP13_OVERHEAD + 1 > jpeg_segments::MAX_PAYLOAD => {
                        warnings.push("IPTC data larger than 64 KB; IPTC not written".into());
                    }
                    Some(r) => {
                        p.iptc = Some(r);
                        copyright_written |= f.copyright_written;
                        if f.other_written {
                            written.add("IPTC");
                        }
                    }
                    None => {}
                }
            }
            // Damaged data only matters when something would have been kept.
            Err(problem) => {
                if !settings.iptc {
                    removed.add("IPTC");
                }
                if settings.iptc || settings.copyright {
                    warnings.push(format!(
                        "IPTC data is damaged ({problem}); IPTC not written"
                    ));
                }
            }
        }
    }

    if copyright_written {
        written.add(LABEL_COPYRIGHT);
    } else if copyright_found && !settings.copyright {
        removed.add(LABEL_COPYRIGHT);
    }

    let source_had_location = exif_had_gps || xmp_had_gps;
    if location_written {
        written.add("GPS location");
    } else if source_had_location {
        removed.add("GPS location");
    }

    p.report.written = written.0;
    p.report.removed = removed.0;
    p.report.warnings = warnings;
    p.report.source_had_location = source_had_location;
    p.report.location_written = location_written;
    p
}

const LABEL_DPI: &str = "Print resolution";
const LABEL_SERIALS: &str = "Serial numbers";
const LABEL_LOCATION_NAMES: &str = "Location names";
const LABEL_COPYRIGHT: &str = "Copyright";

/// Ordered list of unique labels.
#[derive(Default)]
struct Labels(Vec<String>);

impl Labels {
    fn add(&mut self, label: &str) {
        if !self.0.iter().any(|l| l == label) {
            self.0.push(label.to_string());
        }
    }
}

/// The source has photographic EXIF (not just storage tags, and not just
/// Artist and Copyright, which follow the `copyright` switch).
fn source_has_exif(source: &SourceMetadata) -> bool {
    source.exif.is_some()
        || source.gps.is_some()
        || source.ifd0.entries.iter().any(|e| {
            exif_writer::IFD0_ALLOWLIST.contains(&e.tag)
                && !exif_writer::COPYRIGHT_TAGS.contains(&e.tag)
                && !matches!(
                    e.tag,
                    exif_writer::TAG_ORIENTATION
                        | exif_writer::TAG_X_RESOLUTION
                        | exif_writer::TAG_Y_RESOLUTION
                        | exif_writer::TAG_RESOLUTION_UNIT
                )
        })
}

/// Insert metadata segments (and the ICC profile, split into APP2 chunks)
/// right after SOI of an encoder-produced JPEG. Segment order:
/// APP0 JFIF (only without Exif) | APP1 Exif | APP1 XMP | APP2 ICC... | APP13 IPTC.
pub fn inject(
    jpeg: &[u8],
    prepared: &PreparedMetadata,
    icc: Option<&[u8]>,
) -> crate::Result<Vec<u8>> {
    jpeg_segments::inject(jpeg, prepared, icc)
}

#[cfg(test)]
mod tests {
    use super::tiff_structure::test_support::TiffBuilder;
    use super::*;

    const FACTS: OutputFacts = OutputFacts {
        width: 640,
        height: 427,
        color_space: OutputColorSpace::Srgb,
        axes_swapped: false,
        grayscale: false,
    };

    const XMP: &str = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
 exif:GPSLatitude="52,30.0N" exif:GPSLongitude="13,24.0E" crs:Exposure2012="+0.35" photoshop:City="Exampletown">
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Lighthouse</rdf:li></rdf:Alt></dc:title>
<Iptc4xmpExt:PersonInImage><rdf:Bag><rdf:li>Erika Example</rdf:li></rdf:Bag></Iptc4xmpExt:PersonInImage>
</rdf:Description></rdf:RDF></x:xmpmeta>"#;

    fn iim() -> Vec<u8> {
        [
            iptc::dataset(2, 25, b"lighthouse"),
            iptc::dataset(2, 90, b"Exampletown"),
        ]
        .concat()
    }

    fn full_source(order: ByteOrder) -> SourceMetadata {
        let b = TiffBuilder::new(order);
        let tiff = b.build(
            &[
                b.long(256, &[24]),
                b.ascii(0x010F, "Fictional"),
                b.ascii(0x0110, "FX-1"),
                b.short(0x0112, &[6]),
                b.rational(0x011A, &[(300, 1)]),
                b.rational(0x011B, &[(300, 1)]),
                b.short(0x0128, &[2]),
                b.bytes(700, 1, XMP.as_bytes()),
                b.bytes(33723, 7, &iim()),
                b.bytes(34675, 7, &[9; 16]),
            ],
            Some(&[
                b.ascii(0x9003, "2024:06:01 18:22:05"),
                b.ascii(0x9291, "31"),
                b.ascii(0x9011, "+02:00"),
                b.ascii(0xA431, "SN-1"),
                b.bytes(0x927C, 7, b"MAKERNOTE"),
            ]),
            Some(&[
                b.rational(2, &[(52, 1), (30, 1), (0, 1)]),
                b.rational(4, &[(13, 1), (24, 1), (0, 1)]),
            ]),
            None,
        );
        SourceMetadata::from_tiff(&tiff).unwrap()
    }

    #[test]
    fn defaults() {
        let src = full_source(ByteOrder::BigEndian);
        assert_eq!(src.orientation(), 6);
        assert_eq!(src.icc.as_deref(), Some(&[9u8; 16][..]));
        let p = prepare(&src, &MetadataSettings::default(), &FACTS);
        let r = &p.report;
        assert_eq!(r.written, ["EXIF", "Print resolution", "XMP", "IPTC"]);
        assert_eq!(
            r.removed,
            [
                "Maker notes",
                "Serial numbers",
                "Location names",
                "Edit history",
                "People tags",
                "GPS location"
            ]
        );
        assert!(r.warnings.is_empty(), "{:?}", r.warnings);
        assert!(r.source_had_location && !r.location_written);
        assert_eq!(
            r.capture_time.as_deref(),
            Some("2024:06:01 18:22:05.31 +02:00")
        );
        assert_eq!(r.camera.as_deref(), Some("Fictional FX-1"));
        assert_eq!(r.lens, None);
        assert!(p.jfif_density.is_none());
        let xmp = String::from_utf8(p.xmp.unwrap()).unwrap();
        assert!(!xmp.contains("GPS") && !xmp.contains("City") && !xmp.contains("crs:Exposure"));
        assert!(!xmp.contains("PersonInImage") && xmp.contains("Lighthouse"));
        assert_eq!(p.iptc.unwrap(), iptc::dataset(2, 25, b"lighthouse"));
        let back = SourceMetadata::from_exif_block(&p.exif.unwrap()).unwrap();
        assert!(back.gps.is_none());
    }

    #[test]
    fn everything_on() {
        let src = full_source(ByteOrder::LittleEndian);
        let s = MetadataSettings {
            location: true,
            serial_numbers: true,
            edit_history: true,
            people: true,
            ..Default::default()
        };
        let p = prepare(&src, &s, &FACTS);
        assert_eq!(
            p.report.written,
            ["EXIF", "Print resolution", "XMP", "IPTC", "GPS location"]
        );
        assert_eq!(p.report.removed, ["Maker notes"]);
        assert!(
            String::from_utf8(p.xmp.unwrap())
                .unwrap()
                .contains("Erika Example")
        );
        assert!(p.report.location_written);
        assert_eq!(p.iptc.unwrap(), iim());
    }

    #[test]
    fn exif_off_moves_dpi_to_jfif_and_removes_gps_everywhere() {
        let src = full_source(ByteOrder::LittleEndian);
        let s = MetadataSettings {
            exif: false,
            location: true,
            ..Default::default()
        };
        let p = prepare(&src, &s, &FACTS);
        assert!(p.exif.is_none());
        assert_eq!(
            p.jfif_density,
            Some(Density {
                unit: DensityUnit::PerInch,
                x: 300,
                y: 300
            })
        );
        assert!(!String::from_utf8(p.xmp.unwrap()).unwrap().contains("GPS"));
        assert!(p.report.removed.contains(&"EXIF".to_string()));
        assert!(p.report.removed.contains(&"GPS location".to_string()));
        assert!(!p.report.location_written && p.report.capture_time.is_none());
    }

    #[test]
    fn all_off() {
        let src = full_source(ByteOrder::LittleEndian);
        let s = MetadataSettings {
            icc: false,
            exif: false,
            location: false,
            xmp: false,
            edit_history: false,
            iptc: false,
            dpi: false,
            serial_numbers: false,
            copyright: false,
            people: false,
        };
        let p = prepare(&src, &s, &FACTS);
        assert!(
            p.exif.is_none() && p.xmp.is_none() && p.iptc.is_none() && p.jfif_density.is_none()
        );
        assert!(p.report.written.is_empty());
        assert_eq!(
            p.report.removed,
            ["EXIF", "Print resolution", "XMP", "IPTC", "GPS location"]
        );
        assert!(p.report.source_had_location);
    }

    /// Creator and copyright in all three containers, next to other fields.
    fn rights_source() -> SourceMetadata {
        let xmp = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="3"><dc:rights><rdf:Alt><rdf:li xml:lang="x-default">(c) Erika Example</rdf:li></rdf:Alt></dc:rights></rdf:Description></rdf:RDF>"#;
        let iim = [
            iptc::dataset(2, 25, b"lighthouse"),
            iptc::dataset(2, 116, b"(c) Erika Example"),
        ]
        .concat();
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        let tiff = b.build(
            &[
                b.ascii(0x010F, "Fictional"),
                b.ascii(exif_writer::TAG_ARTIST, "Erika Example"),
                b.bytes(700, 1, xmp.as_bytes()),
                b.bytes(33723, 7, &iim),
            ],
            Some(&[b.ascii(0x9003, "2024:06:01 18:22:05")]),
            None,
            None,
        );
        SourceMetadata::from_tiff(&tiff).unwrap()
    }

    #[test]
    fn copyright_crosses_containers() {
        let src = rights_source();
        let has = |data: &Option<Vec<u8>>, needle: &[u8]| {
            data.as_ref()
                .is_some_and(|d| d.windows(needle.len()).any(|w| w == needle))
        };
        for (containers, copyright, written, removed) in [
            (
                true,
                true,
                &["EXIF", "XMP", "IPTC", "Copyright"][..],
                &[][..],
            ),
            (true, false, &["EXIF", "XMP", "IPTC"], &["Copyright"]),
            (false, true, &["Copyright"], &["EXIF", "XMP", "IPTC"]),
            (false, false, &[], &["EXIF", "XMP", "IPTC", "Copyright"]),
        ] {
            let s = MetadataSettings {
                exif: containers,
                xmp: containers,
                iptc: containers,
                copyright,
                ..Default::default()
            };
            let p = prepare(&src, &s, &FACTS);
            let r = &p.report;
            assert_eq!(r.written, written, "{containers} {copyright}");
            assert_eq!(r.removed, removed, "{containers} {copyright}");
            assert!(r.warnings.is_empty(), "{:?}", r.warnings);
            for data in [&p.exif, &p.xmp, &p.iptc] {
                assert_eq!(has(data, b"Erika Example"), copyright);
            }
            assert_eq!(has(&p.exif, b"Fictional"), containers);
            assert_eq!(has(&p.exif, b"2024:06:01"), containers);
            assert_eq!(has(&p.xmp, b"Rating"), containers);
            assert_eq!(has(&p.iptc, b"lighthouse"), containers);
            assert_eq!(r.capture_time.is_some(), containers);
        }
    }

    /// A container that holds only creator and copyright is reported as
    /// "Copyright", never as the container, whatever the switches say.
    #[test]
    fn copyright_only_containers_are_reported_as_copyright() {
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        let exif = SourceMetadata::from_tiff(&b.build(
            &[b.ascii(exif_writer::TAG_ARTIST, "Erika Example")],
            None,
            None,
            None,
        ))
        .unwrap();
        let xmp = SourceMetadata {
            xmp: Some(br#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:rights><rdf:Alt><rdf:li xml:lang="x-default">(c) Erika Example</rdf:li></rdf:Alt></dc:rights></rdf:Description></rdf:RDF></x:xmpmeta>"#.to_vec()),
            ..Default::default()
        };
        let iptc = SourceMetadata {
            iptc: Some(
                [
                    iptc::dataset(1, 90, b"\x1b%G"),
                    iptc::dataset(2, 0, &[0, 4]),
                    iptc::dataset(2, 116, b"(c) Erika Example"),
                ]
                .concat(),
            ),
            ..Default::default()
        };
        for (name, src) in [("exif", &exif), ("xmp", &xmp), ("iptc", &iptc)] {
            for container in [true, false] {
                for copyright in [true, false] {
                    let mut s = MetadataSettings {
                        copyright,
                        ..Default::default()
                    };
                    match name {
                        "exif" => s.exif = container,
                        "xmp" => s.xmp = container,
                        _ => s.iptc = container,
                    }
                    let p = prepare(src, &s, &FACTS);
                    let r = &p.report;
                    let case = format!("{name} {container} {copyright}");
                    if copyright {
                        assert_eq!(r.written, ["Copyright"], "{case}");
                        assert!(r.removed.is_empty(), "{case}: {:?}", r.removed);
                    } else {
                        assert!(r.written.is_empty(), "{case}: {:?}", r.written);
                        assert_eq!(r.removed, ["Copyright"], "{case}");
                    }
                    let segment = match name {
                        "exif" => &p.exif,
                        "xmp" => &p.xmp,
                        _ => &p.iptc,
                    };
                    assert_eq!(segment.is_some(), copyright, "{case}");
                    assert!(r.warnings.is_empty(), "{case}: {:?}", r.warnings);
                }
            }
        }
    }

    #[test]
    fn exif_with_only_artist_is_copyright_not_exif() {
        let b = TiffBuilder::new(ByteOrder::BigEndian);
        let tiff = b.build(
            &[b.ascii(exif_writer::TAG_ARTIST, "Erika Example")],
            None,
            None,
            None,
        );
        let src = SourceMetadata::from_tiff(&tiff).unwrap();
        let off = MetadataSettings {
            exif: false,
            copyright: false,
            ..Default::default()
        };
        let p = prepare(&src, &off, &FACTS);
        assert!(p.exif.is_none());
        assert_eq!(p.report.removed, ["Copyright"]);
        // Exif on, copyright off: nothing left worth a block.
        let p = prepare(
            &src,
            &MetadataSettings {
                copyright: false,
                ..Default::default()
            },
            &FACTS,
        );
        assert!(p.exif.is_none() && p.report.written.is_empty());
        let p = prepare(
            &src,
            &MetadataSettings {
                exif: false,
                ..Default::default()
            },
            &FACTS,
        );
        assert!(p.exif.is_some());
        assert_eq!(p.report.written, ["Copyright"]);
        assert!(p.report.removed.is_empty());
    }

    #[test]
    fn xmp_location_requires_both_coordinates_in_each_packet() {
        let settings = MetadataSettings {
            location: true,
            ..Default::default()
        };
        for (fields, pair) in [
            (r#"v:GPSLatitude="12" v:GPSLongitudeRef="W""#, false),
            (r#"v:GpsLongitude="123""#, false),
            (r#"v:GpsLatitude="12" v:GpsLongitude="123""#, true),
        ] {
            let xmp = format!(
                r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:v="urn:vendor" {fields}/></rdf:RDF>"#
            );
            let src = SourceMetadata {
                xmp: Some(xmp.into_bytes()),
                ..Default::default()
            };
            let p = prepare(&src, &settings, &FACTS);
            assert!(p.xmp.is_some());
            assert_eq!(p.report.source_had_location, pair);
            assert_eq!(p.report.location_written, pair);
        }
    }

    #[test]
    fn removals_are_reported_when_no_xmp_property_survives() {
        let xmp = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:aux="http://ns.adobe.com/exif/1.0/aux/" aux:SerialNumber="12345"/></rdf:RDF>"#;
        let src = SourceMetadata {
            xmp: Some(xmp.as_bytes().to_vec()),
            ..Default::default()
        };
        let p = prepare(&src, &MetadataSettings::default(), &FACTS);
        assert!(p.xmp.is_none());
        assert_eq!(p.report.removed, [LABEL_SERIALS]);
    }

    #[test]
    fn damaged_parts_become_warnings() {
        let src = SourceMetadata {
            byte_order: Some(ByteOrder::LittleEndian),
            xmp: Some(b"<not xml".to_vec()),
            iptc: Some(b"\x1c\x02\x19\xff\xff".to_vec()),
            warnings: vec!["GPS directory is damaged".into()],
            ..Default::default()
        };
        let p = prepare(&src, &MetadataSettings::default(), &FACTS);
        assert!(p.exif.is_none() && p.xmp.is_none() && p.iptc.is_none());
        assert_eq!(p.report.warnings.len(), 3, "{:?}", p.report.warnings);
        assert!(p.report.written.is_empty());
    }

    #[test]
    fn empty_source() {
        let p = prepare(
            &SourceMetadata::default(),
            &MetadataSettings::default(),
            &FACTS,
        );
        assert_eq!(p.report, MetadataReport::default());
        let jpeg = [0xFF, 0xD8, 0xFF, 0xD9];
        let out = inject(&jpeg, &p, None).unwrap();
        assert_eq!(&out[2..4], &[0xFF, 0xE0]);
    }
}
