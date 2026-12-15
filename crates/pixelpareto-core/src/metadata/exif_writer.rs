//! Builds the TIFF structure for the JPEG APP1 Exif segment.
//!
//! The output is always a fresh little-endian ("II") structure. Nothing is
//! copied blindly: IFD0 is rebuilt from an allowlist of descriptive tags,
//! the Exif/GPS/Interop IFDs are copied entry by entry with their values
//! re-encoded from the source byte order, and every pointer is regenerated.
//! Storage tags of the source (strips, tiles, compression, bit depth, ...)
//! never reach the JPEG.

use super::tiff_structure::{
    ByteOrder, Ifd, IfdEntry, TAG_EXIF_IFD, TAG_GPS_IFD, TAG_INTEROP_IFD, TYPE_ASCII, TYPE_BYTE,
    TYPE_LONG, TYPE_RATIONAL, TYPE_SHORT, TYPE_SRATIONAL, TYPE_UNDEFINED, type_size,
};
use super::{Density, DensityUnit, OutputColorSpace, OutputFacts, SourceMetadata};
use crate::settings::MetadataSettings;

/// Largest TIFF structure that fits one APP1 segment: 65535 − 2 (length
/// field) − 6 (`Exif\0\0`).
pub const MAX_EXIF_TIFF_BYTES: usize = 65_527;

pub const TAG_IMAGE_DESCRIPTION: u16 = 0x010E;
pub const TAG_MAKE: u16 = 0x010F;
pub const TAG_MODEL: u16 = 0x0110;
pub const TAG_ORIENTATION: u16 = 0x0112;
pub const TAG_X_RESOLUTION: u16 = 0x011A;
pub const TAG_Y_RESOLUTION: u16 = 0x011B;
pub const TAG_RESOLUTION_UNIT: u16 = 0x0128;
pub const TAG_SOFTWARE: u16 = 0x0131;
pub const TAG_DATE_TIME: u16 = 0x0132;
pub const TAG_ARTIST: u16 = 0x013B;
pub const TAG_YCBCR_POSITIONING: u16 = 0x0213;
pub const TAG_COPYRIGHT: u16 = 0x8298;

pub const TAG_EXIF_VERSION: u16 = 0x9000;
pub const TAG_DATE_TIME_ORIGINAL: u16 = 0x9003;
pub const TAG_DATE_TIME_DIGITIZED: u16 = 0x9004;
pub const TAG_OFFSET_TIME: u16 = 0x9010;
pub const TAG_OFFSET_TIME_ORIGINAL: u16 = 0x9011;
pub const TAG_OFFSET_TIME_DIGITIZED: u16 = 0x9012;
pub const TAG_COMPRESSED_BITS_PER_PIXEL: u16 = 0x9102;
pub const TAG_USER_COMMENT: u16 = 0x9286;
pub const TAG_MAKER_NOTE: u16 = 0x927C;
pub const TAG_SUB_SEC_TIME: u16 = 0x9290;
pub const TAG_SUB_SEC_TIME_ORIGINAL: u16 = 0x9291;
pub const TAG_SUB_SEC_TIME_DIGITIZED: u16 = 0x9292;
pub const TAG_COLOR_SPACE: u16 = 0xA001;
pub const TAG_COMPONENTS_CONFIGURATION: u16 = 0x9101;
pub const TAG_FLASHPIX_VERSION: u16 = 0xA000;
pub const TAG_PIXEL_X_DIMENSION: u16 = 0xA002;
pub const TAG_PIXEL_Y_DIMENSION: u16 = 0xA003;
pub const TAG_BODY_SERIAL_NUMBER: u16 = 0xA431;
pub const TAG_LENS_MODEL: u16 = 0xA434;
pub const TAG_LENS_SERIAL_NUMBER: u16 = 0xA435;
pub const TAG_PADDING: u16 = 0xEA1C;
pub const TAG_OFFSET_SCHEMA: u16 = 0xEA1D;

pub const TAG_INTEROP_INDEX: u16 = 0x0001;
pub const TAG_GPS_LATITUDE: u16 = 0x0002;
pub const TAG_GPS_LONGITUDE: u16 = 0x0004;

/// IFD0 tags that describe the photograph and are carried over. Everything
/// else in IFD0 describes the source file's storage (or is private) and is
/// dropped. Orientation is rewritten as 1; resolution only with `dpi`.
pub const IFD0_ALLOWLIST: [u16; 11] = [
    TAG_IMAGE_DESCRIPTION,
    TAG_MAKE,
    TAG_MODEL,
    TAG_ORIENTATION,
    TAG_X_RESOLUTION,
    TAG_Y_RESOLUTION,
    TAG_RESOLUTION_UNIT,
    TAG_SOFTWARE,
    TAG_DATE_TIME,
    TAG_ARTIST,
    TAG_COPYRIGHT,
];

/// IFD0 tags of the "copyright" switch (creator and rights). They follow
/// that switch instead of `exif`.
pub const COPYRIGHT_TAGS: [u16; 2] = [TAG_ARTIST, TAG_COPYRIGHT];

/// IFD0 entries that [`build`] would copy (descriptive text, valid values).
fn ifd0_text_entry(e: &IfdEntry, order: ByteOrder) -> Option<OutEntry> {
    if !matches!(e.field_type, TYPE_ASCII | TYPE_UNDEFINED)
        || !IFD0_ALLOWLIST.contains(&e.tag)
        || matches!(
            e.tag,
            TAG_ORIENTATION | TAG_X_RESOLUTION | TAG_Y_RESOLUTION | TAG_RESOLUTION_UNIT
        )
    {
        return None;
    }
    reencode(e, order)
}

/// The source has a usable Artist or Copyright in IFD0.
pub fn source_has_copyright(source: &SourceMetadata) -> bool {
    source.byte_order.is_some_and(|order| {
        source
            .ifd0
            .entries
            .iter()
            .any(|e| COPYRIGHT_TAGS.contains(&e.tag) && ifd0_text_entry(e, order).is_some())
    })
}

/// Photographic fields only. Generated JPEG fields, pointers, maker notes,
/// misplaced baseline tags and DNG/private extensions are never copied.
fn photographic_exif(e: &IfdEntry) -> bool {
    match e.tag {
        TAG_EXIF_VERSION | TAG_FLASHPIX_VERSION => e.field_type == TYPE_UNDEFINED && e.count == 4,
        TAG_DATE_TIME_ORIGINAL
        | TAG_DATE_TIME_DIGITIZED
        | TAG_OFFSET_TIME..=TAG_OFFSET_TIME_DIGITIZED
        | TAG_SUB_SEC_TIME..=TAG_SUB_SEC_TIME_DIGITIZED
        | 0x8824
        | 0xA004
        | 0xA420
        | 0xA430
        | TAG_BODY_SERIAL_NUMBER
        | 0xA433
        | TAG_LENS_MODEL
        | TAG_LENS_SERIAL_NUMBER => e.field_type == TYPE_ASCII,
        TAG_USER_COMMENT => matches!(e.field_type, TYPE_UNDEFINED | TYPE_ASCII),
        0x8828 | 0xA20C | 0xA300..=0xA302 | 0xA40B | 0xA462 => e.field_type == TYPE_UNDEFINED,
        0x8831..=0x8835 => e.field_type == TYPE_LONG && e.count == 1,
        0x8827 => e.field_type == TYPE_SHORT && e.count > 0,
        0x9214 => e.field_type == TYPE_SHORT && (2..=4).contains(&e.count),
        0xA214 | 0xA461 => e.field_type == TYPE_SHORT && e.count == 2,
        0x8822
        | 0x8830
        | 0x9207..=0x9209
        | 0xA210
        | 0xA217
        | 0xA401..=0xA403
        | 0xA405..=0xA40A
        | 0xA40C
        | 0xA460 => e.field_type == TYPE_SHORT && e.count == 1,
        0xA432 => e.field_type == TYPE_RATIONAL && e.count == 4,
        0x829A
        | 0x829D
        | 0x9201..=0x9206
        | 0x920A
        | 0x9400..=0x9405
        | 0xA20B
        | 0xA20E
        | 0xA20F
        | 0xA215
        | 0xA404 => matches!(e.field_type, TYPE_RATIONAL | TYPE_SRATIONAL) && e.count == 1,
        // Gamma (0xA500) is not copied: it describes the source's encoding,
        // which the written ICC profile (or sRGB) defines for the JPEG.
        _ => false,
    }
}

fn gps_field(e: &IfdEntry) -> bool {
    match e.tag {
        0 => e.field_type == TYPE_BYTE && e.count == 4,
        1 | 3 | 8..=10 | 12 | 14 | 16 | 18 | 19 | 21 | 23 | 25 | 29 => e.field_type == TYPE_ASCII,
        2 | 4 | 7 | 20 | 22 => e.field_type == TYPE_RATIONAL && e.count == 3,
        5 => e.field_type == TYPE_BYTE && e.count == 1,
        6 | 11 | 13 | 15 | 17 | 24 | 26 | 31 => e.field_type == TYPE_RATIONAL && e.count == 1,
        27 | 28 => e.field_type == TYPE_UNDEFINED,
        30 => e.field_type == TYPE_SHORT && e.count == 1,
        _ => false,
    }
}

/// Tags removed by the "serial numbers" switch: device serials plus the
/// owner's name and the per-image unique ID, which identify a person/camera.
pub const SERIAL_TAGS: [u16; 5] = [
    TAG_BODY_SERIAL_NUMBER,
    TAG_LENS_SERIAL_NUMBER,
    0xC62F, // CameraSerialNumber (DNG)
    0xA430, // CameraOwnerName
    0xA420, // ImageUniqueID
];

/// Protected text is bounded too, so malformed dates or camera names cannot
/// exhaust the space reserved for the other required fields.
const PROTECTED_TAGS: &[u16] = &[
    TAG_MAKE,
    TAG_MODEL,
    TAG_LENS_MODEL,
    TAG_ORIENTATION,
    TAG_X_RESOLUTION,
    TAG_Y_RESOLUTION,
    TAG_RESOLUTION_UNIT,
    TAG_YCBCR_POSITIONING,
    TAG_EXIF_VERSION,
    TAG_COMPONENTS_CONFIGURATION,
    TAG_FLASHPIX_VERSION,
    TAG_COLOR_SPACE,
    TAG_PIXEL_X_DIMENSION,
    TAG_PIXEL_Y_DIMENSION,
    TAG_DATE_TIME_ORIGINAL,
    TAG_DATE_TIME_DIGITIZED,
    TAG_OFFSET_TIME,
    TAG_OFFSET_TIME_ORIGINAL,
    TAG_OFFSET_TIME_DIGITIZED,
    TAG_SUB_SEC_TIME,
    TAG_SUB_SEC_TIME_ORIGINAL,
    TAG_SUB_SEC_TIME_DIGITIZED,
];

/// A directory entry ready to be written, value bytes little-endian.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutEntry {
    pub tag: u16,
    pub field_type: u16,
    pub count: u32,
    pub value: Vec<u8>,
}

impl OutEntry {
    fn short(tag: u16, v: u16) -> Self {
        Self {
            tag,
            field_type: TYPE_SHORT,
            count: 1,
            value: v.to_le_bytes().to_vec(),
        }
    }
    fn rational(tag: u16, num: u32, den: u32) -> Self {
        let mut value = num.to_le_bytes().to_vec();
        value.extend_from_slice(&den.to_le_bytes());
        Self {
            tag,
            field_type: TYPE_RATIONAL,
            count: 1,
            value,
        }
    }
    fn long(tag: u16, v: u32) -> Self {
        Self {
            tag,
            field_type: TYPE_LONG,
            count: 1,
            value: v.to_le_bytes().to_vec(),
        }
    }
    fn ascii(tag: u16, s: &str) -> Self {
        let mut value = s.as_bytes().to_vec();
        value.push(0);
        Self {
            tag,
            field_type: TYPE_ASCII,
            count: value.len() as u32,
            value,
        }
    }
    fn text(&self) -> Option<String> {
        if type_size(self.field_type) != Some(1) {
            return None;
        }
        let end = self
            .value
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(self.value.len());
        let s = String::from_utf8_lossy(&self.value[..end])
            .trim()
            .to_string();
        (!s.is_empty()).then_some(s)
    }
}

/// Re-encodes a source entry as little-endian. Only the baseline types 1–12
/// are accepted; ASCII values get a terminating NUL if they lack one.
pub fn reencode(entry: &IfdEntry, order: ByteOrder) -> Option<OutEntry> {
    if !(1..=12).contains(&entry.field_type) {
        return None;
    }
    let size = type_size(entry.field_type)?;
    if entry.value.len() != (entry.count as usize).checked_mul(size)? {
        return None;
    }
    let mut value = entry.value.clone();
    if entry.field_type == TYPE_UNDEFINED
        && matches!(entry.tag, TAG_USER_COMMENT | 0x001B | 0x001C)
        && value.starts_with(b"UNICODE\0")
    {
        // The character encoding header is byte-oriented. Only the UCS-2
        // text follows TIFF byte order, unless overridden by a BOM.
        let (big_endian, has_bom) = match &value[8..] {
            [0xfe, 0xff, ..] => (true, true),
            [0xff, 0xfe, ..] => (false, true),
            _ => (order == ByteOrder::BigEndian, false),
        };
        if has_bom {
            value.drain(8..10);
        }
        if big_endian {
            for pair in value[8..].as_chunks_mut::<2>().0 {
                pair.reverse();
            }
        }
    } else if order == ByteOrder::BigEndian {
        // RATIONAL/SRATIONAL are two 4-byte integers; DOUBLE is one 8-byte value.
        let word = match entry.field_type {
            5 | 10 => 4,
            _ => size,
        };
        if word > 1 {
            for chunk in value.chunks_exact_mut(word) {
                chunk.reverse();
            }
        }
    }

    if entry.field_type == TYPE_ASCII && value.last() != Some(&0) {
        value.push(0);
    }
    Some(OutEntry {
        tag: entry.tag,
        field_type: entry.field_type,
        count: (value.len() / size) as u32,
        value,
    })
}

/// What [`build`] wrote and dropped.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ExifBuild {
    /// TIFF structure for the APP1 segment, `None` when there is nothing
    /// worth an Exif block.
    pub tiff: Option<Vec<u8>>,
    pub capture_time: Option<String>,
    pub camera: Option<String>,
    pub lens: Option<String>,
    /// Print resolution was written into IFD0.
    pub resolution_written: bool,
    /// GPS coordinates were written.
    pub gps_written: bool,
    pub maker_note_removed: bool,
    pub serials_removed: bool,
    /// Artist or Copyright was written.
    pub copyright_written: bool,
    /// Camera, capture or other EXIF content was written (more than
    /// Artist, Copyright, print resolution and the generated structure).
    pub exif_written: bool,
    pub warnings: Vec<String>,
}

/// True when the GPS IFD holds latitude and longitude.
pub fn gps_has_coordinates(gps: Option<&Ifd>) -> bool {
    gps.is_some_and(|g| g.get(TAG_GPS_LATITUDE).is_some() && g.get(TAG_GPS_LONGITUDE).is_some())
}

/// Print resolution from IFD0, if it is valid and in inches or centimetres.
pub fn source_density(source: &SourceMetadata) -> Option<Density> {
    let order = source.byte_order?;
    let res = |tag| {
        let field = source.ifd0.get(tag)?;
        if field.count != 1 {
            return None;
        }
        let (n, d) = *field.rationals(order)?.first()?;
        if d == 0 || n == 0 {
            return None;
        }
        let v = (f64::from(n) / f64::from(d)).round();
        (v >= 1.0).then(|| v.min(f64::from(u16::MAX)) as u16)
    };
    // TIFF default unit is inch.
    let unit = match source
        .ifd0
        .get(TAG_RESOLUTION_UNIT)
        .and_then(|e| e.first_uint(order))
    {
        None | Some(2) => DensityUnit::PerInch,
        Some(3) => DensityUnit::PerCentimeter,
        _ => return None,
    };
    Some(Density {
        unit,
        x: res(TAG_X_RESOLUTION)?,
        y: res(TAG_Y_RESOLUTION)?,
    })
}

fn tag_name(tag: u16) -> String {
    let name = match tag {
        0x010E => "ImageDescription",
        0x0131 => "Software",
        0x013B => "Artist",
        TAG_USER_COMMENT => "UserComment",
        TAG_COPYRIGHT => "Copyright",
        0x9C9B => "XPTitle",
        0x9C9C => "XPComment",
        0x9C9D => "XPAuthor",
        0x9C9E => "XPKeywords",
        0x9C9F => "XPSubject",
        0xA40B => "DeviceSettingDescription",
        0xA302 => "CFAPattern",
        0x8828 => "OECF",
        0xA20C => "SpatialFrequencyResponse",
        _ => return format!("0x{tag:04X}"),
    };
    name.to_string()
}

/// Builds the Exif TIFF structure. Call when the `exif` switch is on, or
/// when `copyright` is on to write a block with only Artist and Copyright
/// (plus the structure every block gets). Camera, capture, GPS and other
/// IFD0 text follow `exif`; Artist and Copyright follow `copyright`.
pub fn build(
    source: &SourceMetadata,
    settings: &MetadataSettings,
    facts: &OutputFacts,
) -> ExifBuild {
    let mut out = ExifBuild::default();
    let Some(order) = source.byte_order else {
        return out;
    };

    let camera = settings.exif;
    out.serials_removed = camera
        && !settings.serial_numbers
        && [
            Some(&source.ifd0),
            source.exif.as_ref(),
            source.gps.as_ref(),
            source.interop.as_ref(),
        ]
        .into_iter()
        .flatten()
        .any(|dir| dir.entries.iter().any(|e| SERIAL_TAGS.contains(&e.tag)));

    // IFD0.
    let mut ifd0 = Vec::new();
    let mut ifd0_has_content = false;
    for e in &source.ifd0.entries {
        let wanted = if COPYRIGHT_TAGS.contains(&e.tag) {
            settings.copyright
        } else {
            camera
        };
        if !wanted {
            continue;
        }
        if let Some(o) = ifd0_text_entry(e, order) {
            ifd0_has_content = true;
            ifd0.push(o);
        }
    }
    ifd0.push(OutEntry::short(TAG_ORIENTATION, 1));
    if settings.dpi
        && let Some(d) = source_density(source)
    {
        // Copy the exact source rationals; the unit is written explicitly.
        for tag in [TAG_X_RESOLUTION, TAG_Y_RESOLUTION] {
            if let Some(mut o) = source.ifd0.get(tag).and_then(|e| reencode(e, order)) {
                if facts.axes_swapped {
                    o.tag = if tag == TAG_X_RESOLUTION {
                        TAG_Y_RESOLUTION
                    } else {
                        TAG_X_RESOLUTION
                    };
                }
                ifd0.push(o);
            }
        }
        let unit = match d.unit {
            DensityUnit::PerInch => 2,
            DensityUnit::PerCentimeter => 3,
        };
        ifd0.push(OutEntry::short(TAG_RESOLUTION_UNIT, unit));
        out.resolution_written = true;
    } else {
        // Exif 2.32 makes these mandatory in IFD0; without a print
        // resolution to carry, write Exif's default (72 dpi, "unspecified").
        ifd0.push(OutEntry::rational(TAG_X_RESOLUTION, 72, 1));
        ifd0.push(OutEntry::rational(TAG_Y_RESOLUTION, 72, 1));
        ifd0.push(OutEntry::short(TAG_RESOLUTION_UNIT, 2));
    }
    // JPEG chroma samples are centered (JFIF convention). Meaningless for a
    // single-component JPEG.
    if !facts.grayscale {
        ifd0.push(OutEntry::short(TAG_YCBCR_POSITIONING, 1));
    }

    let mut gps: Vec<_> = source
        .gps
        .iter()
        .filter(|_| camera && settings.location)
        .flat_map(|dir| &dir.entries)
        .filter(|e| gps_field(e))
        .filter_map(|e| reencode(e, order))
        .collect();
    let source_exif = source.exif.as_ref().filter(|_| camera);
    if !ifd0_has_content && source_exif.is_none() && gps.is_empty() {
        // Nothing photographic: no Exif block (resolution then goes to JFIF).
        out.resolution_written = false;
        return out;
    }

    // Every written block has an Exif IFD, even for an IFD0-only source.
    let mut exif = Vec::new();
    if let Some(src) = source_exif {
        out.maker_note_removed = src.get(TAG_MAKER_NOTE).is_some();
        exif.extend(
            src.entries
                .iter()
                .filter(|e| {
                    photographic_exif(e)
                        && (settings.serial_numbers || !SERIAL_TAGS.contains(&e.tag))
                })
                .filter_map(|e| reencode(e, order)),
        );
    }
    for (tag, version) in [(TAG_EXIF_VERSION, b"0232"), (TAG_FLASHPIX_VERSION, b"0100")] {
        if !exif.iter().any(|e| e.tag == tag) {
            exif.push(OutEntry {
                tag,
                field_type: TYPE_UNDEFINED,
                count: 4,
                value: version.to_vec(),
            });
        }
    }
    exif.push(OutEntry {
        tag: TAG_COMPONENTS_CONFIGURATION,
        field_type: TYPE_UNDEFINED,
        count: 4,
        value: if facts.grayscale {
            vec![1, 0, 0, 0]
        } else {
            vec![1, 2, 3, 0]
        },
    });
    exif.push(OutEntry::short(
        TAG_COLOR_SPACE,
        facts.color_space.exif_code(),
    ));
    exif.push(OutEntry::long(TAG_PIXEL_X_DIMENSION, facts.width));
    exif.push(OutEntry::long(TAG_PIXEL_Y_DIMENSION, facts.height));

    let mut interop: Vec<_> = source
        .interop
        .iter()
        .filter(|_| camera)
        .flat_map(|dir| &dir.entries)
        .filter(|e| match e.tag {
            0x0002 => e.field_type == TYPE_UNDEFINED && e.count == 4,
            0x1000 => e.field_type == TYPE_ASCII,
            0x1001 | 0x1002 => matches!(e.field_type, TYPE_SHORT | TYPE_LONG) && e.count == 1,
            _ => false,
        })
        .filter_map(|e| reencode(e, order))
        .collect();
    let index = match facts.color_space {
        OutputColorSpace::Srgb => Some("R98"),
        OutputColorSpace::AdobeRgb => Some("R03"),
        OutputColorSpace::Other => None,
    };
    if let Some(index) = index {
        interop.push(OutEntry::ascii(TAG_INTEROP_INDEX, index));
        if !interop.iter().any(|e| e.tag == 2) {
            interop.push(OutEntry {
                tag: 2,
                field_type: TYPE_UNDEFINED,
                count: 4,
                value: b"0100".to_vec(),
            });
        }
    }

    fit_app1(
        [&mut ifd0, &mut exif, &mut interop, &mut gps],
        &mut out.warnings,
    );
    let tiff = serialize(
        &ifd0,
        Some(&exif),
        (!interop.is_empty()).then_some(&interop),
        (!gps.is_empty()).then_some(&gps),
    );
    debug_assert!(tiff.len() <= MAX_EXIF_TIFF_BYTES);

    // Report what was written.
    let find = |list: &[OutEntry], tag| list.iter().find(|e| e.tag == tag).and_then(OutEntry::text);
    let make = find(&ifd0, TAG_MAKE);
    let model = find(&ifd0, TAG_MODEL);
    out.camera = match (make, model) {
        (Some(make), Some(model)) if model.to_lowercase().starts_with(&make.to_lowercase()) => {
            Some(model)
        }
        (Some(make), Some(model)) => Some(format!("{make} {model}")),
        (a, b) => a.or(b),
    };
    out.lens = find(&exif, TAG_LENS_MODEL);
    for (date, sub, off) in [
        (
            TAG_DATE_TIME_ORIGINAL,
            TAG_SUB_SEC_TIME_ORIGINAL,
            TAG_OFFSET_TIME_ORIGINAL,
        ),
        (
            TAG_DATE_TIME_DIGITIZED,
            TAG_SUB_SEC_TIME_DIGITIZED,
            TAG_OFFSET_TIME_DIGITIZED,
        ),
    ] {
        if let Some(mut t) = find(&exif, date) {
            if let Some(s) = find(&exif, sub) {
                t = format!("{t}.{s}");
            }
            if let Some(o) = find(&exif, off) {
                t = format!("{t} {o}");
            }
            out.capture_time = Some(t);
            break;
        }
    }
    out.copyright_written = ifd0.iter().any(|e| COPYRIGHT_TAGS.contains(&e.tag));
    out.exif_written = ifd0.iter().any(|e| {
        IFD0_ALLOWLIST.contains(&e.tag)
            && !COPYRIGHT_TAGS.contains(&e.tag)
            && !matches!(
                e.tag,
                TAG_ORIENTATION | TAG_X_RESOLUTION | TAG_Y_RESOLUTION | TAG_RESOLUTION_UNIT
            )
    }) || exif.iter().any(|e| {
        !matches!(
            e.tag,
            TAG_EXIF_VERSION
                | TAG_FLASHPIX_VERSION
                | TAG_COMPONENTS_CONFIGURATION
                | TAG_COLOR_SPACE
                | TAG_PIXEL_X_DIMENSION
                | TAG_PIXEL_Y_DIMENSION
        )
    }) || !gps.is_empty();
    out.gps_written = gps.iter().any(|e| e.tag == TAG_GPS_LATITUDE)
        && gps.iter().any(|e| e.tag == TAG_GPS_LONGITUDE);
    out.tiff = Some(tiff);
    out
}

/// Reserve each IFD header and pointer, then account for inline values and
/// word padding exactly as write_ifd does. Serialize only the survivors.
fn fit_app1(mut dirs: [&mut Vec<OutEntry>; 4], warnings: &mut Vec<String>) {
    const TEXT_LIMIT: usize = 4096;
    let entry_size = |len: usize| 12 + if len > 4 { len.next_multiple_of(2) } else { 0 };
    let mut total = 8; // TIFF header
    let mut optional = Vec::new();
    let mut counts = [0; 4];
    for (i, dir) in dirs.iter_mut().enumerate() {
        if dir.is_empty() {
            continue;
        }
        dir.sort_by_key(|e| e.tag);
        dir.dedup_by_key(|e| e.tag);
        counts[i] = dir.len();
        total += if i == 0 { 6 } else { 6 + 12 };
        for e in dir.iter_mut() {
            let protected = PROTECTED_TAGS.contains(&e.tag);
            if e.value.len() > TEXT_LIMIT
                && matches!(e.field_type, TYPE_ASCII | TYPE_UNDEFINED)
                && (protected
                    || matches!(
                        e.tag,
                        TAG_IMAGE_DESCRIPTION | TAG_ARTIST | TAG_COPYRIGHT | TAG_USER_COMMENT
                    ))
            {
                warnings.push(format!(
                    "EXIF tag {} truncated to {TEXT_LIMIT} bytes",
                    tag_name(e.tag)
                ));
                e.value.truncate(TEXT_LIMIT);
                if e.field_type == TYPE_ASCII {
                    e.value[TEXT_LIMIT - 1] = 0;
                }
                e.count = TEXT_LIMIT as u32;
            }
            let len = e.value.len();
            total += entry_size(len);
            if !protected {
                optional.push((len, i, e.tag));
            }
        }
    }
    if total <= MAX_EXIF_TIFF_BYTES {
        return;
    }
    optional.sort_unstable();
    let mut dropped = std::collections::HashSet::new();
    for (len, i, tag) in optional.into_iter().rev() {
        dropped.insert((i, tag));
        total -= entry_size(len);
        counts[i] -= 1;
        if counts[i] == 0 {
            total -= 6 + 12;
        }
        warnings.push(format!(
            "EXIF tag {} ({len} bytes) dropped: EXIF data must fit in 64 KB",
            tag_name(tag)
        ));
        if total <= MAX_EXIF_TIFF_BYTES {
            break;
        }
    }
    for (i, dir) in dirs.into_iter().enumerate() {
        dir.retain(|e| !dropped.contains(&(i, e.tag)));
    }
}

/// Writes the directories in order IFD0, Exif, Interop, GPS and patches the
/// pointer entries. Input lists must be sorted and free of pointer tags.
fn serialize(
    ifd0: &[OutEntry],
    exif: Option<&[OutEntry]>,
    interop: Option<&[OutEntry]>,
    gps: Option<&[OutEntry]>,
) -> Vec<u8> {
    let with_pointers = |list: &[OutEntry], ptrs: &[u16]| {
        let mut v = list.to_vec();
        v.extend(ptrs.iter().map(|&t| OutEntry::long(t, 0)));
        v.sort_by_key(|e| e.tag);
        v
    };
    let mut p0 = Vec::new();
    if exif.is_some() {
        p0.push(TAG_EXIF_IFD);
    }
    if gps.is_some() {
        p0.push(TAG_GPS_IFD);
    }
    let ifd0 = with_pointers(ifd0, &p0);
    let exif = exif.map(|e| {
        with_pointers(
            e,
            if interop.is_some() {
                &[TAG_INTEROP_IFD]
            } else {
                &[]
            },
        )
    });

    let mut buf = b"II*\0\x08\0\0\0".to_vec();
    let ptr0 = write_ifd(&mut buf, &ifd0);
    let exif_at = exif.as_ref().map(|e| write_ifd(&mut buf, e));
    let interop_at = interop.map(|i| write_ifd(&mut buf, i));
    let gps_at = gps.map(|g| write_ifd(&mut buf, g));

    let patch = |buf: &mut Vec<u8>, ptrs: &[(u16, usize)], tag: u16, target: usize| {
        if let Some(&(_, pos)) = ptrs.iter().find(|(t, _)| *t == tag) {
            buf[pos..pos + 4].copy_from_slice(&(target as u32).to_le_bytes());
        }
    };
    if let Some((exif_ptrs, exif_off)) = &exif_at {
        patch(&mut buf, &ptr0.0, TAG_EXIF_IFD, *exif_off);
        if let Some((_, interop_off)) = &interop_at {
            patch(&mut buf, exif_ptrs, TAG_INTEROP_IFD, *interop_off);
        }
    }
    if let Some((_, gps_off)) = &gps_at {
        patch(&mut buf, &ptr0.0, TAG_GPS_IFD, *gps_off);
    }
    buf
}

/// Appends one IFD (word-aligned) followed by its out-of-line values.
/// Returns the value-field position of each entry and the IFD offset.
fn write_ifd(buf: &mut Vec<u8>, entries: &[OutEntry]) -> (Vec<(u16, usize)>, usize) {
    if buf.len() % 2 == 1 {
        buf.push(0);
    }
    let start = buf.len();
    let table_len = 2 + entries.len() * 12 + 4;
    let mut data = Vec::new();
    let mut positions = Vec::with_capacity(entries.len());
    buf.extend((entries.len() as u16).to_le_bytes());
    for (i, e) in entries.iter().enumerate() {
        buf.extend(e.tag.to_le_bytes());
        buf.extend(e.field_type.to_le_bytes());
        buf.extend(e.count.to_le_bytes());
        positions.push((e.tag, start + 2 + i * 12 + 8));
        if e.value.len() <= 4 {
            let mut v = e.value.clone();
            v.resize(4, 0);
            buf.extend(v);
        } else {
            let at = start + table_len + data.len();
            buf.extend((at as u32).to_le_bytes());
            data.extend(&e.value);
            if data.len() % 2 == 1 {
                data.push(0);
            }
        }
    }
    buf.extend(0u32.to_le_bytes());
    buf.extend(data);
    (positions, start)
}

#[cfg(test)]
mod tests {
    use super::super::tiff_structure::test_support::{E, TiffBuilder};
    use super::super::tiff_structure::{TYPE_DOUBLE, TYPE_FLOAT, TYPE_SSHORT, read_tiff_metadata};
    use super::*;

    const FACTS: OutputFacts = OutputFacts {
        width: 1600,
        height: 1067,
        color_space: OutputColorSpace::AdobeRgb,
        axes_swapped: false,
        grayscale: false,
    };

    fn source(order: ByteOrder) -> SourceMetadata {
        let b = TiffBuilder::new(order);
        let tiff = b.build(
            &[
                b.long(256, &[24]),
                b.long(257, &[16]),
                b.short(258, &[16, 16, 16]),
                b.short(259, &[1]),
                b.short(262, &[2]),
                b.long(273, &[4096]),
                b.short(277, &[3]),
                b.long(278, &[16]),
                b.long(279, &[2304]),
                b.ascii(TAG_MAKE, "Fictional"),
                b.ascii(TAG_MODEL, "Fictional FX-1"),
                b.short(TAG_ORIENTATION, &[6]),
                b.rational(TAG_X_RESOLUTION, &[(300, 1)]),
                b.rational(TAG_Y_RESOLUTION, &[(300, 1)]),
                b.short(TAG_RESOLUTION_UNIT, &[2]),
                b.ascii(TAG_SOFTWARE, "Example Raw Developer 1.0"),
                b.ascii(TAG_DATE_TIME, "2024:06:02 09:00:00"),
                b.ascii(TAG_ARTIST, "Erika Example"),
                b.ascii(TAG_COPYRIGHT, "(c) 2024 Erika Example"),
                b.ascii(0xC62F, "SN-IFD0-123"),
                b.long(330, &[0]),
            ],
            Some(&[
                b.rational(0x829A, &[(1, 250)]),
                b.rational(0x829D, &[(56, 10)]),
                b.short(0x8827, &[400]),
                b.bytes(TAG_EXIF_VERSION, 7, b"0231"),
                b.ascii(TAG_DATE_TIME_ORIGINAL, "2024:06:01 18:22:05"),
                b.ascii(TAG_DATE_TIME_DIGITIZED, "2024:06:01 18:22:05"),
                b.ascii(TAG_OFFSET_TIME_ORIGINAL, "+02:00"),
                b.ascii(TAG_SUB_SEC_TIME_ORIGINAL, "31"),
                b.rational_typed(0x9204, 10, &[(-1i32 as u32, 3)]),
                b.rational(0x920A, &[(35, 1)]),
                b.bytes(TAG_MAKER_NOTE, 7, b"FICTIONAL\0\x01\x02\x03\x04\x05\x06"),
                b.short(TAG_COLOR_SPACE, &[0xFFFF]),
                b.long(TAG_PIXEL_X_DIMENSION, &[24]),
                b.long(TAG_PIXEL_Y_DIMENSION, &[16]),
                b.ascii(TAG_BODY_SERIAL_NUMBER, "SN-BODY-42"),
                b.ascii(TAG_LENS_MODEL, "Fictional 35mm F1.8"),
                b.ascii(TAG_LENS_SERIAL_NUMBER, "SN-LENS-7"),
                b.rational(0xA432, &[(35, 1), (35, 1), (18, 10), (18, 10)]),
                b.bytes(TAG_PADDING, 7, &[0; 20]),
                b.short(TAG_COMPRESSED_BITS_PER_PIXEL, &[1]),
            ]),
            Some(&[
                b.bytes(0, 1, &[2, 3, 0, 0]),
                b.ascii(1, "N"),
                b.rational(2, &[(52, 1), (30, 1), (0, 1)]),
                b.ascii(3, "E"),
                b.rational(4, &[(13, 1), (24, 1), (0, 1)]),
            ]),
            Some(&[b.ascii(1, "R03"), b.bytes(2, 7, b"0100")]),
        );
        read_tiff_metadata(&tiff).unwrap()
    }

    fn parse_out(tiff: &[u8]) -> exif::Exif {
        exif::Reader::new()
            .read_raw(tiff.to_vec())
            .expect("kamadak-exif parses our output")
    }

    fn field(e: &exif::Exif, tag: exif::Tag) -> Option<&exif::Field> {
        e.get_field(tag, exif::In::PRIMARY)
    }

    #[test]
    fn rebuilds_from_both_byte_orders() {
        let settings = MetadataSettings::default();
        let mut results = Vec::new();
        for order in [ByteOrder::LittleEndian, ByteOrder::BigEndian] {
            let src = source(order);
            let out = build(&src, &settings, &FACTS);
            let tiff = out.tiff.clone().unwrap();
            assert_eq!(&tiff[..4], b"II*\0");
            let e = parse_out(&tiff);
            use exif::{Tag, Value};
            assert_eq!(
                field(&e, Tag::Orientation).unwrap().value.get_uint(0),
                Some(1)
            );
            assert_eq!(
                field(&e, Tag::PixelXDimension).unwrap().value.get_uint(0),
                Some(1600)
            );
            assert_eq!(
                field(&e, Tag::PixelYDimension).unwrap().value.get_uint(0),
                Some(1067)
            );
            assert!(matches!(
                field(&e, Tag::PixelXDimension).unwrap().value,
                Value::Long(_)
            ));
            match &field(&e, Tag::ExposureTime).unwrap().value {
                Value::Rational(v) => assert_eq!((v[0].num, v[0].denom), (1, 250)),
                v => panic!("{v:?}"),
            }
            match &field(&e, Tag::ExposureBiasValue).unwrap().value {
                Value::SRational(v) => assert_eq!((v[0].num, v[0].denom), (-1, 3)),
                v => panic!("{v:?}"),
            }
            match &field(&e, Tag::LensSpecification).unwrap().value {
                Value::Rational(v) => assert_eq!(v.len(), 4),
                v => panic!("{v:?}"),
            }
            assert_eq!(
                field(&e, Tag::PhotographicSensitivity)
                    .unwrap()
                    .value
                    .get_uint(0),
                Some(400)
            );
            assert_eq!(
                field(&e, Tag::ColorSpace).unwrap().value.get_uint(0),
                Some(0xFFFF)
            );
            assert_eq!(
                field(&e, Tag::XResolution)
                    .unwrap()
                    .display_value()
                    .to_string(),
                "300"
            );
            assert_eq!(
                field(&e, Tag::ResolutionUnit).unwrap().value.get_uint(0),
                Some(2)
            );
            assert!(
                field(&e, Tag::GPSLatitude).is_none(),
                "location is off by default"
            );
            assert!(field(&e, Tag::BodySerialNumber).is_none());
            assert!(field(&e, Tag::LensSerialNumber).is_none());
            assert!(field(&e, Tag::MakerNote).is_none());
            for t in [
                Tag::ImageWidth,
                Tag::ImageLength,
                Tag::BitsPerSample,
                Tag::Compression,
                Tag::PhotometricInterpretation,
                Tag::StripOffsets,
                Tag::SamplesPerPixel,
                Tag::RowsPerStrip,
                Tag::StripByteCounts,
                Tag::CompressedBitsPerPixel,
            ] {
                assert!(field(&e, t).is_none(), "{t} must not be copied");
            }
            assert!(
                e.fields()
                    .all(|f| f.tag.number() != 0xC62F && f.tag.number() != 330)
            );
            assert!(e.fields().all(|f| f.tag.number() != TAG_PADDING));
            let interop = e
                .get_field(Tag::InteroperabilityIndex, exif::In::PRIMARY)
                .unwrap();
            assert_eq!(interop.display_value().to_string(), "\"R03\"");

            assert_eq!(
                out.capture_time.as_deref(),
                Some("2024:06:01 18:22:05.31 +02:00")
            );
            assert_eq!(out.camera.as_deref(), Some("Fictional FX-1"));
            assert_eq!(out.lens.as_deref(), Some("Fictional 35mm F1.8"));
            assert!(out.maker_note_removed && out.serials_removed && !out.gps_written);
            assert!(out.resolution_written);
            assert!(out.warnings.is_empty());
            results.push(tiff);
        }
        assert_eq!(
            results[0], results[1],
            "output is independent of source byte order"
        );
    }

    #[test]
    fn location_serials_and_srgb() {
        let settings = MetadataSettings {
            location: true,
            serial_numbers: true,
            ..Default::default()
        };
        let facts = OutputFacts {
            color_space: OutputColorSpace::Srgb,
            grayscale: false,
            ..FACTS
        };
        let out = build(&source(ByteOrder::BigEndian), &settings, &facts);
        let e = parse_out(out.tiff.as_ref().unwrap());
        use exif::Tag;
        let lat = e.get_field(Tag::GPSLatitude, exif::In::PRIMARY).unwrap();
        assert_eq!(lat.display_value().to_string(), "52 deg 30 min 0 sec");
        assert_eq!(
            e.get_field(Tag::GPSVersionID, exif::In::PRIMARY)
                .unwrap()
                .value
                .get_uint(0),
            Some(2)
        );
        assert_eq!(
            field(&e, Tag::BodySerialNumber)
                .unwrap()
                .display_value()
                .to_string(),
            "\"SN-BODY-42\""
        );
        assert_eq!(
            field(&e, Tag::ColorSpace).unwrap().value.get_uint(0),
            Some(1)
        );
        let interop = field(&e, Tag::InteroperabilityIndex).unwrap();
        assert_eq!(interop.display_value().to_string(), "\"R98\"");
        assert!(field(&e, Tag::InteroperabilityVersion).is_some());
        assert!(out.gps_written && !out.serials_removed);
    }

    #[test]
    fn copyright_follows_its_own_switch() {
        use exif::Tag;
        let src = source(ByteOrder::BigEndian);
        assert!(source_has_copyright(&src));
        for exif_on in [true, false] {
            for copyright in [true, false] {
                let settings = MetadataSettings {
                    exif: exif_on,
                    copyright,
                    location: true,
                    serial_numbers: true,
                    ..Default::default()
                };
                let out = build(&src, &settings, &FACTS);
                assert_eq!(out.copyright_written, copyright);
                assert_eq!(out.exif_written, exif_on);
                if !exif_on && !copyright {
                    assert!(out.tiff.is_none() && !out.resolution_written);
                    continue;
                }
                let e = parse_out(out.tiff.as_ref().unwrap());
                for t in [Tag::Artist, Tag::Copyright] {
                    assert_eq!(field(&e, t).is_some(), copyright, "{t}");
                }
                for t in [
                    Tag::Make,
                    Tag::Model,
                    Tag::Software,
                    Tag::DateTime,
                    Tag::DateTimeOriginal,
                    Tag::ExposureTime,
                    Tag::LensModel,
                    Tag::BodySerialNumber,
                    Tag::GPSLatitude,
                ] {
                    assert_eq!(field(&e, t).is_some(), exif_on, "{t}");
                }
                // The structure of every block, and print resolution (dpi).
                for t in [
                    Tag::Orientation,
                    Tag::ExifVersion,
                    Tag::ColorSpace,
                    Tag::PixelXDimension,
                    Tag::XResolution,
                    Tag::InteroperabilityIndex,
                ] {
                    assert!(field(&e, t).is_some(), "{t}");
                }
                assert!(out.resolution_written);
                assert_eq!(out.gps_written, exif_on);
                assert_eq!(out.maker_note_removed, exif_on);
                assert_eq!(out.capture_time.is_some(), exif_on);
                assert_eq!(out.camera.is_some(), exif_on);
                assert!(out.warnings.is_empty());
            }
        }
        // Serials are only reported where camera data is written.
        let settings = MetadataSettings {
            exif: false,
            ..Default::default()
        };
        assert!(!build(&src, &settings, &FACTS).serials_removed);
    }

    #[test]
    fn dpi_off_and_no_exif_ifd() {
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        let t = b.build(
            &[
                b.ascii(TAG_MAKE, "Fictional"),
                b.rational(TAG_X_RESOLUTION, &[(300, 1)]),
            ],
            None,
            None,
            None,
        );
        let src = read_tiff_metadata(&t).unwrap();
        let settings = MetadataSettings {
            dpi: false,
            ..Default::default()
        };
        let out = build(&src, &settings, &FACTS);
        let e = parse_out(out.tiff.as_ref().unwrap());
        // Exif's default, not the source's 300 dpi.
        assert_eq!(
            field(&e, exif::Tag::XResolution).map(|f| f.display_value().to_string()),
            Some("72".to_string())
        );
        assert!(field(&e, exif::Tag::PixelXDimension).is_some());
        assert!(field(&e, exif::Tag::ColorSpace).is_some());
        assert!(!out.resolution_written);
        assert_eq!(out.camera.as_deref(), Some("Fictional"));
    }

    #[test]
    fn storage_only_source_gives_no_exif_block() {
        let b = TiffBuilder::new(ByteOrder::BigEndian);
        let t = b.build(
            &[
                b.long(256, &[24]),
                b.short(TAG_ORIENTATION, &[8]),
                b.rational(TAG_X_RESOLUTION, &[(300, 1)]),
                b.rational(TAG_Y_RESOLUTION, &[(300, 1)]),
            ],
            None,
            None,
            None,
        );
        let src = read_tiff_metadata(&t).unwrap();
        let out = build(&src, &MetadataSettings::default(), &FACTS);
        assert!(out.tiff.is_none());
        assert!(!out.resolution_written);
        assert_eq!(
            source_density(&src),
            Some(Density {
                unit: DensityUnit::PerInch,
                x: 300,
                y: 300
            })
        );
    }

    #[test]
    fn density_edge_cases() {
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        let dens = |ifd0: &[E]| {
            source_density(&read_tiff_metadata(&b.build(ifd0, None, None, None)).unwrap())
        };
        let x = b.rational(TAG_X_RESOLUTION, &[(1181, 10)]);
        let y = b.rational(TAG_Y_RESOLUTION, &[(118, 1)]);
        assert_eq!(
            dens(&[x.clone(), y.clone(), b.short(TAG_RESOLUTION_UNIT, &[3])]),
            Some(Density {
                unit: DensityUnit::PerCentimeter,
                x: 118,
                y: 118
            })
        );
        assert_eq!(
            dens(&[x.clone(), y.clone(), b.short(TAG_RESOLUTION_UNIT, &[1])]),
            None
        );
        assert_eq!(dens(std::slice::from_ref(&x)), None);
        assert_eq!(dens(&[b.rational(TAG_X_RESOLUTION, &[(1, 0)]), y]), None);
        assert_eq!(
            dens(&[
                b.rational(TAG_X_RESOLUTION, &[(u32::MAX, 1)]),
                b.rational(TAG_Y_RESOLUTION, &[(1, 1)])
            ])
            .map(|d| d.x),
            Some(u16::MAX)
        );
    }

    #[test]
    fn reencode_types() {
        let be = |tag, ty, count, value: &[u8]| IfdEntry {
            tag,
            field_type: ty,
            count,
            value: value.to_vec(),
        };
        let o = ByteOrder::BigEndian;
        assert_eq!(
            reencode(&be(1, TYPE_SHORT, 2, &[0, 1, 0, 2]), o)
                .unwrap()
                .value,
            [1, 0, 2, 0]
        );
        assert_eq!(
            reencode(&be(1, TYPE_SSHORT, 1, &[0xFF, 0xFE]), o)
                .unwrap()
                .value,
            [0xFE, 0xFF]
        );
        assert_eq!(
            reencode(&be(1, TYPE_LONG, 1, &[0, 0, 1, 2]), o)
                .unwrap()
                .value,
            [2, 1, 0, 0]
        );
        assert_eq!(
            reencode(&be(1, TYPE_FLOAT, 1, &[1, 2, 3, 4]), o)
                .unwrap()
                .value,
            [4, 3, 2, 1]
        );
        assert_eq!(
            reencode(&be(1, 5, 1, &[0, 0, 0, 1, 0, 0, 0, 2]), o)
                .unwrap()
                .value,
            [1, 0, 0, 0, 2, 0, 0, 0]
        );
        assert_eq!(
            reencode(&be(1, TYPE_DOUBLE, 1, &[1, 2, 3, 4, 5, 6, 7, 8]), o)
                .unwrap()
                .value,
            [8, 7, 6, 5, 4, 3, 2, 1]
        );
        assert_eq!(
            reencode(&be(1, TYPE_UNDEFINED, 3, b"abc"), o)
                .unwrap()
                .value,
            b"abc"
        );
        // ASCII gets a NUL.
        let a = reencode(&be(1, TYPE_ASCII, 3, b"abc"), o).unwrap();
        assert_eq!((a.count, a.value.as_slice()), (4, &b"abc\0"[..]));
        // LE input is copied.
        assert_eq!(
            reencode(&be(1, TYPE_SHORT, 1, &[1, 2]), ByteOrder::LittleEndian)
                .unwrap()
                .value,
            [1, 2]
        );
        // Unsupported types and inconsistent lengths are rejected.
        assert!(reencode(&be(1, 13, 1, &[0; 4]), o).is_none());
        assert!(reencode(&be(1, 16, 1, &[0; 8]), o).is_none());
        assert!(reencode(&be(1, TYPE_LONG, 2, &[0; 4]), o).is_none());
    }

    #[test]
    fn oversized_user_comment_is_capped() {
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        let mut comment = b"ASCII\0\0\0".to_vec();
        comment.extend(vec![b'x'; 70_000]);
        let t = b.build(
            &[
                b.ascii(TAG_MAKE, "Fictional"),
                b.ascii(TAG_IMAGE_DESCRIPTION, &"d".repeat(1000)),
            ],
            Some(&[
                b.ascii(TAG_DATE_TIME_ORIGINAL, "2024:06:01 18:22:05"),
                b.bytes(0x9286, 7, &comment),
            ]),
            None,
            None,
        );
        let src = read_tiff_metadata(&t).unwrap();
        let out = build(&src, &MetadataSettings::default(), &FACTS);
        let tiff = out.tiff.unwrap();
        assert!(tiff.len() <= MAX_EXIF_TIFF_BYTES);
        let e = parse_out(&tiff);
        assert!(
            matches!(&field(&e, exif::Tag::UserComment).unwrap().value, exif::Value::Undefined(data, _) if data.len() == 4096)
        );
        assert!(field(&e, exif::Tag::ImageDescription).is_some());
        assert!(field(&e, exif::Tag::DateTimeOriginal).is_some());
        assert_eq!(out.warnings.len(), 1);
        assert!(
            out.warnings[0].contains("UserComment"),
            "{:?}",
            out.warnings
        );
    }

    #[test]
    fn optional_entries_are_trimmed_largest_first_and_dates_survive() {
        let b = TiffBuilder::new(ByteOrder::BigEndian);
        let t = b.build(
            &[
                b.ascii(TAG_SOFTWARE, &"s".repeat(36_000)),
                b.ascii(TAG_ARTIST, &"a".repeat(10_000)),
                b.ascii(TAG_COPYRIGHT, &"c".repeat(66_000)),
                b.ascii(TAG_IMAGE_DESCRIPTION, &"d".repeat(5_000)),
            ],
            Some(&[
                b.ascii(TAG_DATE_TIME_DIGITIZED, "2024:06:01 18:22:05"),
                b.ascii(TAG_OFFSET_TIME_DIGITIZED, "+02:00"),
                b.ascii(TAG_SUB_SEC_TIME_DIGITIZED, "31"),
                b.ascii(TAG_OFFSET_TIME, "+02:00"),
                b.ascii(TAG_SUB_SEC_TIME, "12"),
                b.ascii(0xA430, &"o".repeat(33_000)),
            ]),
            None,
            None,
        );
        let out = build(
            &read_tiff_metadata(&t).unwrap(),
            // CameraOwnerName (0xA430) is an identifier: keep it for this test.
            &MetadataSettings {
                serial_numbers: true,
                ..Default::default()
            },
            &FACTS,
        );
        assert_eq!(
            out.capture_time.as_deref(),
            Some("2024:06:01 18:22:05.31 +02:00")
        );
        assert_eq!(out.warnings.len(), 4);
        assert!(out.warnings[3].contains("Software"));
        let tiff = out.tiff.unwrap();
        assert!(tiff.len() <= MAX_EXIF_TIFF_BYTES);
        let back = read_tiff_metadata(&tiff).unwrap();
        assert!(back.ifd0.get(TAG_SOFTWARE).is_none());
        for tag in [TAG_IMAGE_DESCRIPTION, TAG_COPYRIGHT, TAG_ARTIST] {
            let field = back.ifd0.get(tag).unwrap();
            assert_eq!(field.count, 4096);
            assert_eq!(field.value.last(), Some(&0));
        }
        let exif = back.exif.unwrap();
        assert!(exif.get(0xA430).is_some());
        assert!(back.ifd0.get(TAG_YCBCR_POSITIONING).is_some());
        for tag in [
            TAG_OFFSET_TIME,
            TAG_SUB_SEC_TIME,
            TAG_EXIF_VERSION,
            TAG_FLASHPIX_VERSION,
            TAG_COMPONENTS_CONFIGURATION,
            TAG_COLOR_SPACE,
            TAG_PIXEL_X_DIMENSION,
            TAG_PIXEL_Y_DIMENSION,
        ] {
            assert!(exif.get(tag).is_some(), "{tag:04X}");
        }
    }

    #[test]
    fn misplaced_entries_are_excluded_even_with_all_switches_on() {
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        let bad = [
            b.long(273, &[123]),
            b.short(TAG_ORIENTATION, &[6]),
            b.ascii(0xC62F, "TEST-SN"),
            b.long(0xC612, &[1]),
            b.short(0xFFFF, &[1]),
        ];
        let t = b.build(&[], Some(&bad), Some(&bad), Some(&bad));
        let settings = MetadataSettings {
            location: true,
            serial_numbers: true,
            ..Default::default()
        };
        let out = build(&read_tiff_metadata(&t).unwrap(), &settings, &FACTS);
        let back = read_tiff_metadata(&out.tiff.unwrap()).unwrap();
        assert!(back.gps.is_none());
        for dir in [back.exif.unwrap(), back.interop.unwrap()] {
            for tag in [273, TAG_ORIENTATION, 0xC62F, 0xC612, 0xFFFF] {
                assert!(dir.get(tag).is_none());
            }
        }
    }

    #[test]
    fn no_byte_order_means_nothing() {
        let out = build(
            &SourceMetadata::default(),
            &MetadataSettings::default(),
            &FACTS,
        );
        assert!(out.tiff.is_none());
    }

    #[test]
    fn output_reparses_with_our_parser() {
        let out = build(
            &source(ByteOrder::BigEndian),
            &MetadataSettings {
                location: true,
                ..Default::default()
            },
            &FACTS,
        );
        let back = read_tiff_metadata(out.tiff.as_ref().unwrap()).unwrap();
        assert!(back.warnings.is_empty());
        assert_eq!(back.orientation(), 1);
        assert!(gps_has_coordinates(back.gps.as_ref()));
        assert!(back.interop.is_some());
        // Every IFD is sorted ascending.
        for ifd in [
            Some(&back.ifd0),
            back.exif.as_ref(),
            back.gps.as_ref(),
            back.interop.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            assert!(ifd.entries.windows(2).all(|w| w[0].tag < w[1].tag));
        }
    }
}
