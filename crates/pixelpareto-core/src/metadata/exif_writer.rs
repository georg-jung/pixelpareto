//! Builds the TIFF structure for the JPEG APP1 Exif segment.
//!
//! The output is always a fresh little-endian ("II") structure. Nothing is
//! copied blindly: IFD0 is rebuilt from an allowlist of descriptive tags,
//! the Exif/GPS/Interop IFDs are copied entry by entry with their values
//! re-encoded from the source byte order, and every pointer is regenerated.
//! Storage tags of the source (strips, tiles, compression, bit depth, ...)
//! never reach the JPEG.

use super::tiff_structure::{
    ByteOrder, Ifd, IfdEntry, TAG_EXIF_IFD, TAG_GPS_IFD, TAG_INTEROP_IFD, TYPE_ASCII, TYPE_LONG,
    TYPE_SHORT, TYPE_UNDEFINED, type_size,
};
use super::{Density, DensityUnit, OutputFacts, SourceMetadata};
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

/// Exif IFD tags that are never copied: maker notes (internal offsets break
/// when moved), values about the source's compression, offset bookkeeping
/// of other writers, and pointers (regenerated).
const EXIF_DENYLIST: [u16; 9] = [
    TAG_MAKER_NOTE,
    TAG_COMPRESSED_BITS_PER_PIXEL,
    TAG_OFFSET_SCHEMA,
    TAG_PADDING,
    TAG_EXIF_IFD,
    TAG_GPS_IFD,
    TAG_INTEROP_IFD,
    TAG_PIXEL_X_DIMENSION,
    TAG_PIXEL_Y_DIMENSION,
];

/// Serial-number tags (Exif IFD). There are no standard serial tags in IFD0
/// (the DNG `CameraSerialNumber` 0xC62F is dropped by the IFD0 allowlist).
pub const SERIAL_TAGS: [u16; 2] = [TAG_BODY_SERIAL_NUMBER, TAG_LENS_SERIAL_NUMBER];

/// Tags never dropped to make the block fit 64 KB.
const PROTECTED_TAGS: [u16; 16] = [
    TAG_MAKE,
    TAG_MODEL,
    TAG_ORIENTATION,
    TAG_X_RESOLUTION,
    TAG_Y_RESOLUTION,
    TAG_RESOLUTION_UNIT,
    TAG_EXIF_VERSION,
    TAG_DATE_TIME_ORIGINAL,
    TAG_DATE_TIME_DIGITIZED,
    TAG_OFFSET_TIME_ORIGINAL,
    TAG_SUB_SEC_TIME_ORIGINAL,
    TAG_COLOR_SPACE,
    TAG_PIXEL_X_DIMENSION,
    TAG_PIXEL_Y_DIMENSION,
    TAG_LENS_MODEL,
    TAG_COPYRIGHT,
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
    if order == ByteOrder::BigEndian {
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
    let mut count = entry.count;
    if entry.field_type == TYPE_ASCII && value.last() != Some(&0) {
        value.push(0);
        count += 1;
    }
    Some(OutEntry {
        tag: entry.tag,
        field_type: entry.field_type,
        count,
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
        let (n, d) = *source.ifd0.get(tag)?.rationals(order)?.first()?;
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
        0x9286 => "UserComment",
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

/// Builds the Exif TIFF structure. Call only when the `exif` switch is on.
pub fn build(
    source: &SourceMetadata,
    settings: &MetadataSettings,
    facts: &OutputFacts,
) -> ExifBuild {
    let mut out = ExifBuild::default();
    let Some(order) = source.byte_order else {
        return out;
    };

    // IFD0.
    let mut ifd0 = Vec::new();
    let mut ifd0_has_content = false;
    for e in &source.ifd0.entries {
        if !IFD0_ALLOWLIST.contains(&e.tag)
            || matches!(
                e.tag,
                TAG_ORIENTATION | TAG_X_RESOLUTION | TAG_Y_RESOLUTION | TAG_RESOLUTION_UNIT
            )
        {
            continue;
        }
        if let Some(o) = reencode(e, order) {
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
            if let Some(o) = source.ifd0.get(tag).and_then(|e| reencode(e, order)) {
                ifd0.push(o);
            }
        }
        let unit = match d.unit {
            DensityUnit::PerInch => 2,
            DensityUnit::PerCentimeter => 3,
        };
        ifd0.push(OutEntry::short(TAG_RESOLUTION_UNIT, unit));
        out.resolution_written = true;
    }
    // JPEG chroma samples are centered (JFIF convention).
    ifd0.push(OutEntry::short(TAG_YCBCR_POSITIONING, 1));

    // Exif IFD.
    let mut exif = None;
    if let Some(src) = &source.exif {
        let mut entries = Vec::new();
        for e in &src.entries {
            if e.tag == TAG_MAKER_NOTE {
                out.maker_note_removed = true;
                continue;
            }
            if EXIF_DENYLIST.contains(&e.tag) {
                continue;
            }
            if !settings.serial_numbers && SERIAL_TAGS.contains(&e.tag) {
                out.serials_removed = true;
                continue;
            }
            let Some(mut o) = reencode(e, order) else {
                continue;
            };
            if e.tag == TAG_COLOR_SPACE && facts.converted_to_srgb {
                o = OutEntry::short(TAG_COLOR_SPACE, 1);
            }
            entries.push(o);
        }
        if !entries.iter().any(|e| e.tag == TAG_EXIF_VERSION) {
            entries.push(OutEntry {
                tag: TAG_EXIF_VERSION,
                field_type: TYPE_UNDEFINED,
                count: 4,
                value: b"0232".to_vec(),
            });
        }
        // Required for JPEG by Exif 2.3x but absent from TIFF exports; always
        // rewritten because it describes the *output* sample layout (YCbCr).
        entries.retain(|e| e.tag != TAG_COMPONENTS_CONFIGURATION);
        {
            entries.push(OutEntry {
                tag: TAG_COMPONENTS_CONFIGURATION,
                field_type: TYPE_UNDEFINED,
                count: 4,
                value: if facts.grayscale {
                    vec![1, 0, 0, 0]
                } else {
                    vec![1, 2, 3, 0]
                },
            });
        }
        if !entries.iter().any(|e| e.tag == TAG_FLASHPIX_VERSION) {
            entries.push(OutEntry {
                tag: TAG_FLASHPIX_VERSION,
                field_type: TYPE_UNDEFINED,
                count: 4,
                value: b"0100".to_vec(),
            });
        }
        if facts.converted_to_srgb && !entries.iter().any(|e| e.tag == TAG_COLOR_SPACE) {
            entries.push(OutEntry::short(TAG_COLOR_SPACE, 1));
        }
        entries.push(OutEntry::long(TAG_PIXEL_X_DIMENSION, facts.width));
        entries.push(OutEntry::long(TAG_PIXEL_Y_DIMENSION, facts.height));
        exif = Some(entries);
    }

    // Interoperability IFD (only inside an Exif IFD).
    let mut interop = None;
    if let (Some(_), Some(src)) = (&exif, &source.interop) {
        let mut entries: Vec<OutEntry> = src
            .entries
            .iter()
            .filter(|e| !matches!(e.tag, TAG_EXIF_IFD | TAG_GPS_IFD | TAG_INTEROP_IFD))
            .filter_map(|e| reencode(e, order))
            .collect();
        if facts.converted_to_srgb {
            entries.retain(|e| e.tag != TAG_INTEROP_INDEX);
            entries.push(OutEntry::ascii(TAG_INTEROP_INDEX, "R98"));
        }
        if !entries.is_empty() {
            interop = Some(entries);
        }
    }

    // GPS IFD.
    let mut gps = None;
    if settings.location
        && let Some(src) = &source.gps
    {
        let entries: Vec<OutEntry> = src
            .entries
            .iter()
            .filter(|e| !matches!(e.tag, TAG_EXIF_IFD | TAG_GPS_IFD | TAG_INTEROP_IFD))
            .filter_map(|e| reencode(e, order))
            .collect();
        if !entries.is_empty() {
            gps = Some(entries);
        }
    }

    if !ifd0_has_content && exif.is_none() && gps.is_none() {
        // Nothing photographic: no Exif block (resolution then goes to JFIF).
        out.resolution_written = false;
        return out;
    }

    for list in [
        Some(&mut ifd0),
        exif.as_mut(),
        interop.as_mut(),
        gps.as_mut(),
    ]
    .into_iter()
    .flatten()
    {
        normalize(list);
    }

    // Make it fit one APP1 segment.
    let mut tiff = serialize(&ifd0, exif.as_deref(), interop.as_deref(), gps.as_deref());
    while tiff.len() > MAX_EXIF_TIFF_BYTES {
        let victim = [
            Some(&mut ifd0),
            exif.as_mut(),
            interop.as_mut(),
            gps.as_mut(),
        ]
        .into_iter()
        .flatten()
        .enumerate()
        .flat_map(|(li, list)| {
            list.iter()
                .enumerate()
                .filter(|(_, e)| !PROTECTED_TAGS.contains(&e.tag))
                .map(move |(ei, e)| (e.value.len(), li, ei))
                .collect::<Vec<_>>()
        })
        .max();
        let Some((_, li, ei)) = victim else {
            out.warnings
                .push("EXIF data too large for a JPEG; EXIF not written".into());
            return out;
        };
        let list = [
            Some(&mut ifd0),
            exif.as_mut(),
            interop.as_mut(),
            gps.as_mut(),
        ]
        .into_iter()
        .flatten()
        .nth(li);
        if let Some(list) = list {
            let removed = list.remove(ei);
            out.warnings.push(format!(
                "EXIF tag {} ({} bytes) dropped: EXIF data must fit in 64 KB",
                tag_name(removed.tag),
                removed.value.len()
            ));
        }
        tiff = serialize(&ifd0, exif.as_deref(), interop.as_deref(), gps.as_deref());
    }

    // Report what was written.
    let find = |list: Option<&Vec<OutEntry>>, tag| {
        list.and_then(|l| l.iter().find(|e| e.tag == tag))
            .and_then(OutEntry::text)
    };
    let make = find(Some(&ifd0), TAG_MAKE);
    let model = find(Some(&ifd0), TAG_MODEL);
    out.camera = match (make, model) {
        (Some(make), Some(model)) if model.to_lowercase().starts_with(&make.to_lowercase()) => {
            Some(model)
        }
        (Some(make), Some(model)) => Some(format!("{make} {model}")),
        (a, b) => a.or(b),
    };
    out.lens = find(exif.as_ref(), TAG_LENS_MODEL);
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
        if let Some(mut t) = find(exif.as_ref(), date) {
            if let Some(s) = find(exif.as_ref(), sub) {
                t = format!("{t}.{s}");
            }
            if let Some(o) = find(exif.as_ref(), off) {
                t = format!("{t} {o}");
            }
            out.capture_time = Some(t);
            break;
        }
    }
    out.gps_written = gps.as_ref().is_some_and(|g| {
        g.iter().any(|e| e.tag == TAG_GPS_LATITUDE) && g.iter().any(|e| e.tag == TAG_GPS_LONGITUDE)
    });
    out.tiff = Some(tiff);
    out
}

/// Sorts by tag and removes duplicate tags (first occurrence wins).
fn normalize(list: &mut Vec<OutEntry>) {
    let mut seen = Vec::with_capacity(list.len());
    list.retain(|e| {
        if seen.contains(&e.tag) {
            false
        } else {
            seen.push(e.tag);
            true
        }
    });
    list.sort_by_key(|e| e.tag);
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
        converted_to_srgb: false,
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
            converted_to_srgb: true,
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
        assert!(field(&e, exif::Tag::XResolution).is_none());
        assert!(field(&e, exif::Tag::PixelXDimension).is_none());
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
    fn oversized_block_drops_largest_optional_entries() {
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
        assert!(field(&e, exif::Tag::UserComment).is_none());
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
