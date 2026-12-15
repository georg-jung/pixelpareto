//! Bounded, panic-free parser for TIFF-structured metadata (TIFF files and
//! Exif blocks).
//!
//! Only directory structures and the metadata blobs they reference are read,
//! never pixel data. Every offset, count and size is checked before use:
//!
//! - A broken header or IFD0 directory makes the whole parse fail with
//!   [`crate::Error::Malformed`].
//! - A broken *entry* (value out of range, absurd size, unknown type) only
//!   drops that entry; a broken sub-IFD (Exif, GPS, Interop) or blob only
//!   drops that part. Both are recorded in [`SourceMetadata::warnings`] when
//!   the lost part was something we would have used.
//!
//! Classic TIFF (`II*\0`, `MM\0*`) and BigTIFF (`II+\0`, `MM\0+`) are
//! supported. Entry values are kept in the *source* byte order together with
//! their type and count; [`super::exif_writer`] re-encodes them.

use super::SourceMetadata;

/// Most entries accepted in one directory. Real files have < 100.
pub const MAX_ENTRIES: u64 = 4096;
/// Largest value (or blob) accepted for one entry.
pub const MAX_VALUE_BYTES: u64 = 16 << 20;
/// Total value bytes kept from one file, across all directories.
const MAX_TOTAL_BYTES: u64 = 64 << 20;

pub const TAG_ORIENTATION: u16 = 0x0112;
pub const TAG_XMP: u16 = 700;
pub const TAG_IPTC: u16 = 33723;
pub const TAG_PHOTOSHOP_IRB: u16 = 34377;
pub const TAG_ICC: u16 = 34675;
pub const TAG_EXIF_IFD: u16 = 0x8769;
pub const TAG_GPS_IFD: u16 = 0x8825;
pub const TAG_INTEROP_IFD: u16 = 0xA005;

// TIFF field types.
pub const TYPE_BYTE: u16 = 1;
pub const TYPE_ASCII: u16 = 2;
pub const TYPE_SHORT: u16 = 3;
pub const TYPE_LONG: u16 = 4;
pub const TYPE_RATIONAL: u16 = 5;
pub const TYPE_SBYTE: u16 = 6;
pub const TYPE_UNDEFINED: u16 = 7;
pub const TYPE_SSHORT: u16 = 8;
pub const TYPE_SLONG: u16 = 9;
pub const TYPE_SRATIONAL: u16 = 10;
pub const TYPE_FLOAT: u16 = 11;
pub const TYPE_DOUBLE: u16 = 12;
pub const TYPE_IFD: u16 = 13;
pub const TYPE_LONG8: u16 = 16;
pub const TYPE_SLONG8: u16 = 17;
pub const TYPE_IFD8: u16 = 18;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteOrder {
    LittleEndian,
    BigEndian,
}

impl ByteOrder {
    /// Reads a u16 from the first two bytes. Callers guarantee the length.
    pub fn u16(self, b: &[u8]) -> u16 {
        let a = [b[0], b[1]];
        match self {
            ByteOrder::LittleEndian => u16::from_le_bytes(a),
            ByteOrder::BigEndian => u16::from_be_bytes(a),
        }
    }

    pub fn u32(self, b: &[u8]) -> u32 {
        let a = [b[0], b[1], b[2], b[3]];
        match self {
            ByteOrder::LittleEndian => u32::from_le_bytes(a),
            ByteOrder::BigEndian => u32::from_be_bytes(a),
        }
    }

    pub fn u64(self, b: &[u8]) -> u64 {
        let a = [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]];
        match self {
            ByteOrder::LittleEndian => u64::from_le_bytes(a),
            ByteOrder::BigEndian => u64::from_be_bytes(a),
        }
    }
}

/// Size in bytes of one component of a TIFF field type, `None` for unknown types.
pub fn type_size(field_type: u16) -> Option<usize> {
    Some(match field_type {
        TYPE_BYTE | TYPE_ASCII | TYPE_SBYTE | TYPE_UNDEFINED => 1,
        TYPE_SHORT | TYPE_SSHORT => 2,
        TYPE_LONG | TYPE_SLONG | TYPE_FLOAT | TYPE_IFD => 4,
        TYPE_RATIONAL | TYPE_SRATIONAL | TYPE_DOUBLE | TYPE_LONG8 | TYPE_SLONG8 | TYPE_IFD8 => 8,
        _ => return None,
    })
}

/// One directory entry with its value bytes in the source byte order.
///
/// Invariant (for entries produced by the parser): `value.len() ==
/// count * type_size(field_type)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IfdEntry {
    pub tag: u16,
    pub field_type: u16,
    pub count: u32,
    pub value: Vec<u8>,
}

impl IfdEntry {
    /// Unsigned integer values of a BYTE/SHORT/LONG/LONG8/IFD entry.
    pub fn uints(&self, order: ByteOrder) -> Option<Vec<u64>> {
        let size = match self.field_type {
            TYPE_BYTE => 1,
            TYPE_SHORT => 2,
            TYPE_LONG | TYPE_IFD => 4,
            TYPE_LONG8 | TYPE_IFD8 => 8,
            _ => return None,
        };
        Some(
            self.value
                .chunks_exact(size)
                .map(|c| match size {
                    1 => u64::from(c[0]),
                    2 => u64::from(order.u16(c)),
                    4 => u64::from(order.u32(c)),
                    _ => order.u64(c),
                })
                .collect(),
        )
    }

    /// First unsigned integer value.
    pub fn first_uint(&self, order: ByteOrder) -> Option<u64> {
        self.uints(order)?.first().copied()
    }

    /// Numerator/denominator pairs of a RATIONAL entry.
    pub fn rationals(&self, order: ByteOrder) -> Option<Vec<(u32, u32)>> {
        if self.field_type != TYPE_RATIONAL {
            return None;
        }
        let (pairs, _) = self.value.as_chunks::<8>();
        Some(
            pairs
                .iter()
                .map(|c| (order.u32(&c[..4]), order.u32(&c[4..])))
                .collect(),
        )
    }

    /// Text of an ASCII (or 1-byte UNDEFINED/BYTE) entry: up to the first
    /// NUL, lossily decoded as UTF-8, surrounding whitespace trimmed.
    pub fn text(&self) -> Option<String> {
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
        Some(s)
    }
}

/// A directory: entries in file order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ifd {
    pub entries: Vec<IfdEntry>,
}

impl Ifd {
    /// The first entry with this tag.
    pub fn get(&self, tag: u16) -> Option<&IfdEntry> {
        self.entries.iter().find(|e| e.tag == tag)
    }
}

struct Parser<'a> {
    data: &'a [u8],
    order: ByteOrder,
    big: bool,
    visited: Vec<u64>,
    total: u64,
}

/// Result of reading one directory: entries plus per-entry problems.
struct RawIfd {
    entries: Vec<IfdEntry>,
    /// (tag, problem) for entries that were dropped.
    dropped: Vec<(u16, String)>,
}

impl<'a> Parser<'a> {
    fn slice(&self, offset: u64, len: u64) -> Option<&'a [u8]> {
        let data: &'a [u8] = self.data;
        let end = offset.checked_add(len)?;
        if end > data.len() as u64 {
            return None;
        }
        data.get(usize::try_from(offset).ok()?..usize::try_from(end).ok()?)
    }

    /// Reads a directory. Out-of-line values of entries whose tag `keep`
    /// rejects are skipped unread (no memory, no budget).
    fn read_ifd(&mut self, offset: u64, keep: fn(u16) -> bool) -> Result<RawIfd, String> {
        if self.visited.contains(&offset) {
            return Err(format!("directory loop at offset {offset}"));
        }
        if self.visited.len() >= 16 {
            return Err("too many directories".into());
        }
        self.visited.push(offset);
        let order = self.order;
        let (count_len, entry_len, inline_len) = if self.big { (8, 20, 8) } else { (2, 12, 4) };
        let count_bytes = self
            .slice(offset, count_len)
            .ok_or_else(|| format!("directory offset {offset} is outside the file"))?;
        let n = if self.big {
            order.u64(count_bytes)
        } else {
            u64::from(order.u16(count_bytes))
        };
        if n > MAX_ENTRIES {
            return Err(format!("directory claims {n} entries"));
        }
        let table = self
            .slice(offset + count_len, n * entry_len)
            .ok_or_else(|| "directory is truncated".to_string())?;
        let mut out = RawIfd {
            entries: Vec::new(),
            dropped: Vec::new(),
        };
        for raw in table.chunks_exact(entry_len as usize) {
            let tag = order.u16(&raw[0..2]);
            let field_type = order.u16(&raw[2..4]);
            let (count, field) = if self.big {
                (order.u64(&raw[4..12]), &raw[12..20])
            } else {
                (u64::from(order.u32(&raw[4..8])), &raw[8..12])
            };
            let inline = type_size(field_type)
                .and_then(|size| count.checked_mul(size as u64))
                .is_some_and(|len| len <= inline_len);
            if !inline && !keep(tag) {
                continue;
            }
            match self.read_value(field_type, count, field, inline_len) {
                Ok(value) => out.entries.push(IfdEntry {
                    tag,
                    field_type,
                    // read_value guarantees count fits (size <= MAX_VALUE_BYTES).
                    count: u32::try_from(count).unwrap_or(u32::MAX),
                    value,
                }),
                Err(problem) => out.dropped.push((tag, problem)),
            }
        }
        Ok(out)
    }

    fn read_value(
        &mut self,
        field_type: u16,
        count: u64,
        field: &[u8],
        inline_len: u64,
    ) -> Result<Vec<u8>, String> {
        let size = type_size(field_type).ok_or_else(|| format!("unknown type {field_type}"))?;
        let len = count
            .checked_mul(size as u64)
            .filter(|&l| l <= MAX_VALUE_BYTES)
            .ok_or_else(|| format!("value of {count} × {size} bytes is too large"))?;
        if len <= inline_len {
            return Ok(field[..len as usize].to_vec());
        }
        if self.total.saturating_add(len) > MAX_TOTAL_BYTES {
            return Err("metadata exceeds the total size limit".into());
        }
        let offset = if self.big {
            self.order.u64(field)
        } else {
            u64::from(self.order.u32(field))
        };
        let bytes = self
            .slice(offset, len)
            .ok_or_else(|| format!("value at offset {offset} ({len} bytes) is outside the file"))?;
        self.total += len;
        Ok(bytes.to_vec())
    }

    /// Offset stored in a sub-IFD pointer entry.
    fn pointer(&self, entry: &IfdEntry) -> Option<u64> {
        match entry.field_type {
            TYPE_LONG | TYPE_IFD | TYPE_LONG8 | TYPE_IFD8 => entry.first_uint(self.order),
            _ => None,
        }
    }

    /// Reads a sub-IFD referenced by `tag` in `parent`. Failures become warnings.
    fn sub_ifd(
        &mut self,
        parent: &Ifd,
        tag: u16,
        name: &str,
        warnings: &mut Vec<String>,
    ) -> Option<Ifd> {
        let entry = parent.get(tag)?;
        let Some(offset) = self.pointer(entry) else {
            warnings.push(format!(
                "{name} directory pointer is invalid; {name} data ignored"
            ));
            return None;
        };
        match self.read_ifd(offset, |_| true) {
            Ok(raw) => {
                report_dropped(&raw.dropped, name, warnings);
                Some(Ifd {
                    entries: raw.entries,
                })
            }
            Err(problem) => {
                warnings.push(format!(
                    "{name} directory is damaged ({problem}); {name} data ignored"
                ));
                None
            }
        }
    }
}

fn report_dropped(dropped: &[(u16, String)], ifd_name: &str, warnings: &mut Vec<String>) {
    for (tag, problem) in dropped {
        warnings.push(format!("{ifd_name} tag 0x{tag:04X} ignored: {problem}"));
    }
}

/// Tags of IFD0 we use; a damaged entry with one of these is worth a warning.
fn ifd0_tag_is_relevant(tag: u16) -> bool {
    super::exif_writer::IFD0_ALLOWLIST.contains(&tag)
        || matches!(
            tag,
            TAG_XMP | TAG_IPTC | TAG_PHOTOSHOP_IRB | TAG_ICC | TAG_EXIF_IFD | TAG_GPS_IFD
        )
}

/// Parses the header and the first image directory of a TIFF structure, the
/// Exif/GPS/Interop sub-IFDs and the XMP/IPTC/ICC blobs.
///
/// A JPEG APP1 payload with its `Exif\0\0` prefix is accepted too.
///
/// IFD0 entries for XMP, IPTC, Photoshop IRB and ICC are moved into the
/// dedicated fields of [`SourceMetadata`] and are not repeated in `ifd0`.
pub fn read_tiff_metadata(file: &[u8]) -> crate::Result<SourceMetadata> {
    let malformed = |m: &str| crate::Error::Malformed(format!("TIFF metadata: {m}"));
    let file = file.strip_prefix(b"Exif\0\0").unwrap_or(file);
    if file.len() < 8 {
        return Err(malformed("too short for a TIFF header"));
    }
    let order = match &file[0..2] {
        b"II" => ByteOrder::LittleEndian,
        b"MM" => ByteOrder::BigEndian,
        _ => return Err(malformed("missing TIFF byte-order mark")),
    };
    let (big, ifd0_offset) = match order.u16(&file[2..4]) {
        42 => (false, u64::from(order.u32(&file[4..8]))),
        43 => {
            if file.len() < 16 || order.u16(&file[4..6]) != 8 || order.u16(&file[6..8]) != 0 {
                return Err(malformed("invalid BigTIFF header"));
            }
            (true, order.u64(&file[8..16]))
        }
        _ => return Err(malformed("invalid TIFF magic number")),
    };
    let mut parser = Parser {
        data: file,
        order,
        big,
        visited: Vec::new(),
        total: 0,
    };
    let raw0 = parser
        // Image data tags (strip tables, Photoshop layers, ...) can be
        // large and are not needed here; inline values cost nothing.
        .read_ifd(ifd0_offset, |t| {
            ifd0_tag_is_relevant(t) || t == 256 || t == 257
        })
        .map_err(|m| malformed(&format!("IFD0: {m}")))?;

    let mut warnings = Vec::new();
    let relevant: Vec<_> = raw0
        .dropped
        .iter()
        .filter(|(t, _)| ifd0_tag_is_relevant(*t))
        .cloned()
        .collect();
    report_dropped(&relevant, "IFD0", &mut warnings);

    let mut meta = SourceMetadata {
        byte_order: Some(order),
        ..Default::default()
    };
    let mut irb = None;
    for entry in raw0.entries {
        match entry.tag {
            TAG_XMP => set_once(&mut meta.xmp, entry.value),
            TAG_IPTC => set_once(&mut meta.iptc, entry.value),
            TAG_PHOTOSHOP_IRB => set_once(&mut irb, entry.value),
            TAG_ICC => set_once(&mut meta.icc, entry.value),
            _ => meta.ifd0.entries.push(entry),
        }
    }

    meta.exif = parser.sub_ifd(&meta.ifd0, TAG_EXIF_IFD, "Exif", &mut warnings);
    meta.gps = parser.sub_ifd(&meta.ifd0, TAG_GPS_IFD, "GPS", &mut warnings);
    if let Some(exif) = &meta.exif {
        meta.interop = parser.sub_ifd(exif, TAG_INTEROP_IFD, "Interoperability", &mut warnings);
    }

    if meta.iptc.is_none()
        && let Some(irb) = irb
    {
        match super::iptc::iptc_from_photoshop_irb(&irb) {
            Ok(found) => meta.iptc = found,
            Err(problem) => warnings.push(format!(
                "Photoshop resources are damaged ({problem}); IPTC ignored"
            )),
        }
    }
    meta.warnings = warnings;
    Ok(meta)
}

fn set_once(slot: &mut Option<Vec<u8>>, value: Vec<u8>) {
    if slot.is_none() && !value.is_empty() {
        *slot = Some(value);
    }
}

/// EXIF orientation (1–8) from IFD0. Missing or invalid values mean 1.
pub fn orientation(ifd0: &Ifd, order: Option<ByteOrder>) -> u16 {
    let Some(order) = order else { return 1 };
    ifd0.get(TAG_ORIENTATION)
        .and_then(|e| e.first_uint(order))
        .filter(|v| (1..=8).contains(v))
        .map_or(1, |v| v as u16)
}

#[cfg(test)]
pub(crate) mod test_support {
    //! A tiny TIFF builder for tests, in either byte order.

    use super::ByteOrder;

    #[derive(Clone)]
    pub struct E {
        pub tag: u16,
        pub ty: u16,
        pub count: u32,
        /// Value bytes already in the target byte order.
        pub value: Vec<u8>,
    }

    pub struct TiffBuilder {
        pub order: ByteOrder,
    }

    impl TiffBuilder {
        pub fn new(order: ByteOrder) -> Self {
            Self { order }
        }
        pub fn u16b(&self, v: u16) -> [u8; 2] {
            match self.order {
                ByteOrder::LittleEndian => v.to_le_bytes(),
                ByteOrder::BigEndian => v.to_be_bytes(),
            }
        }
        pub fn u32b(&self, v: u32) -> [u8; 4] {
            match self.order {
                ByteOrder::LittleEndian => v.to_le_bytes(),
                ByteOrder::BigEndian => v.to_be_bytes(),
            }
        }
        pub fn short(&self, tag: u16, vals: &[u16]) -> E {
            E {
                tag,
                ty: 3,
                count: vals.len() as u32,
                value: vals.iter().flat_map(|v| self.u16b(*v)).collect(),
            }
        }
        pub fn long(&self, tag: u16, vals: &[u32]) -> E {
            E {
                tag,
                ty: 4,
                count: vals.len() as u32,
                value: vals.iter().flat_map(|v| self.u32b(*v)).collect(),
            }
        }
        pub fn rational(&self, tag: u16, vals: &[(u32, u32)]) -> E {
            self.rational_typed(tag, 5, vals)
        }
        pub fn rational_typed(&self, tag: u16, ty: u16, vals: &[(u32, u32)]) -> E {
            E {
                tag,
                ty,
                count: vals.len() as u32,
                value: vals
                    .iter()
                    .flat_map(|(n, d)| [self.u32b(*n), self.u32b(*d)].concat())
                    .collect(),
            }
        }
        pub fn ascii(&self, tag: u16, s: &str) -> E {
            let mut v = s.as_bytes().to_vec();
            v.push(0);
            E {
                tag,
                ty: 2,
                count: v.len() as u32,
                value: v,
            }
        }
        pub fn bytes(&self, tag: u16, ty: u16, b: &[u8]) -> E {
            E {
                tag,
                ty,
                count: b.len() as u32,
                value: b.to_vec(),
            }
        }

        /// Builds a TIFF with IFD0 and optional Exif/GPS/Interop sub-IFDs
        /// (pointer entries are added automatically).
        pub fn build(
            &self,
            ifd0: &[E],
            exif: Option<&[E]>,
            gps: Option<&[E]>,
            interop: Option<&[E]>,
        ) -> Vec<u8> {
            let mut out = match self.order {
                ByteOrder::LittleEndian => b"II*\0".to_vec(),
                ByteOrder::BigEndian => b"MM\0*".to_vec(),
            };
            out.extend(self.u32b(8));
            let mut ifd0 = ifd0.to_vec();
            let mut exif = exif.map(<[E]>::to_vec);
            if exif.is_some() {
                ifd0.push(self.long(0x8769, &[0]));
            }
            if gps.is_some() {
                ifd0.push(self.long(0x8825, &[0]));
            }
            if let (Some(e), Some(_)) = (exif.as_mut(), interop) {
                e.push(self.long(0xA005, &[0]));
            }
            let p0 = self.write_ifd(&mut out, &ifd0);
            let pe = exif.as_ref().map(|e| self.write_ifd(&mut out, e));
            let pg = gps.map(|g| self.write_ifd(&mut out, g));
            let pi = interop.map(|i| self.write_ifd(&mut out, i));
            // Patch pointers.
            let patch = |out: &mut Vec<u8>, ptrs: &[(u16, usize)], tag: u16, target: usize| {
                if let Some((_, pos)) = ptrs.iter().find(|(t, _)| *t == tag) {
                    out[*pos..*pos + 4].copy_from_slice(&self.u32b(target as u32));
                }
            };
            if let Some((pe_ptrs, pe_off)) = &pe {
                patch(&mut out, &p0.0, 0x8769, *pe_off);
                if let Some((_, pi_off)) = &pi {
                    patch(&mut out, pe_ptrs, 0xA005, *pi_off);
                }
            }
            if let Some((_, pg_off)) = &pg {
                patch(&mut out, &p0.0, 0x8825, *pg_off);
            }
            out
        }

        /// Writes an IFD at the end of `out`; returns (value positions of each tag, IFD offset).
        fn write_ifd(&self, out: &mut Vec<u8>, entries: &[E]) -> (Vec<(u16, usize)>, usize) {
            if out.len() % 2 == 1 {
                out.push(0);
            }
            let start = out.len();
            let table_len = 2 + entries.len() * 12 + 4;
            let mut data_pos = start + table_len;
            let mut table = Vec::new();
            let mut data = Vec::new();
            let mut positions = Vec::new();
            table.extend(self.u16b(entries.len() as u16));
            for (i, e) in entries.iter().enumerate() {
                table.extend(self.u16b(e.tag));
                table.extend(self.u16b(e.ty));
                table.extend(self.u32b(e.count));
                positions.push((e.tag, start + 2 + i * 12 + 8));
                if e.value.len() <= 4 {
                    let mut v = e.value.clone();
                    v.resize(4, 0);
                    table.extend(v);
                } else {
                    table.extend(self.u32b(data_pos as u32));
                    data.extend(&e.value);
                    if e.value.len() % 2 == 1 {
                        data.push(0);
                    }
                    data_pos = start + table_len + data.len();
                }
            }
            table.extend(self.u32b(0));
            out.extend(table);
            out.extend(data);
            (positions, start)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{self, TiffBuilder};
    use super::*;
    use proptest::prelude::*;

    fn both() -> [ByteOrder; 2] {
        [ByteOrder::LittleEndian, ByteOrder::BigEndian]
    }

    fn sample(order: ByteOrder) -> Vec<u8> {
        let b = TiffBuilder::new(order);
        b.build(
            &[
                b.long(256, &[24]),
                b.short(0x0112, &[6]),
                b.ascii(0x010F, "Fictional Optics"),
                b.rational(0x011A, &[(300, 1)]),
                b.bytes(700, 1, b"<x:xmpmeta/>"),
                b.long(33723, &[0x0500_021C, 0x6261_7A01]),
                b.bytes(34675, 7, &[1, 2, 3, 4, 5, 6]),
            ],
            Some(&[
                b.ascii(0x9003, "2024:06:01 18:22:05"),
                b.rational(0x829A, &[(1, 250)]),
            ]),
            Some(&[b.bytes(0, 1, &[2, 3, 0, 0]), b.ascii(1, "N")]),
            Some(&[b.ascii(1, "R98")]),
        )
    }

    #[test]
    fn parses_both_byte_orders() {
        for order in both() {
            let m = read_tiff_metadata(&sample(order)).unwrap();
            assert_eq!(m.byte_order, Some(order));
            assert_eq!(orientation(&m.ifd0, m.byte_order), 6);
            assert_eq!(
                m.ifd0.get(0x010F).unwrap().text().unwrap(),
                "Fictional Optics"
            );
            assert_eq!(
                m.ifd0.get(0x011A).unwrap().rationals(order).unwrap(),
                vec![(300, 1)]
            );
            assert_eq!(m.ifd0.get(256).unwrap().first_uint(order), Some(24));
            let exif = m.exif.as_ref().unwrap();
            assert_eq!(
                exif.get(0x9003).unwrap().text().unwrap(),
                "2024:06:01 18:22:05"
            );
            assert_eq!(
                exif.get(0x829A).unwrap().rationals(order).unwrap(),
                vec![(1, 250)]
            );
            assert_eq!(m.gps.as_ref().unwrap().entries.len(), 2);
            assert_eq!(
                m.interop.as_ref().unwrap().get(1).unwrap().text().unwrap(),
                "R98"
            );
            assert_eq!(m.xmp.as_deref(), Some(&b"<x:xmpmeta/>"[..]));
            assert_eq!(m.icc.as_deref(), Some(&[1u8, 2, 3, 4, 5, 6][..]));
            // IPTC (type LONG) is taken as raw bytes, not swapped.
            assert_eq!(m.iptc.as_ref().unwrap().len(), 8);
            // Blob tags are not repeated in ifd0.
            assert!(m.ifd0.get(700).is_none() && m.ifd0.get(34675).is_none());
            assert!(m.warnings.is_empty(), "{:?}", m.warnings);
        }
    }

    #[test]
    fn iptc_long_bytes_are_raw_file_bytes() {
        for order in both() {
            let b = TiffBuilder::new(order);
            let raw = [0x1C, 2, 5, 0, 3, b'a', b'b', b'c'];
            let e = test_support::E {
                tag: 33723,
                ty: 4,
                count: 2,
                value: raw.to_vec(),
            };
            let tiff = b.build(&[e], None, None, None);
            let m = read_tiff_metadata(&tiff).unwrap();
            assert_eq!(m.iptc.as_deref(), Some(&raw[..]));
        }
    }

    #[test]
    fn orientation_defaults() {
        let b = TiffBuilder::new(ByteOrder::BigEndian);
        for (vals, expect) in [(vec![0u16], 1u16), (vec![9], 1), (vec![8], 8), (vec![], 1)] {
            let t = b.build(&[b.short(0x0112, &vals)], None, None, None);
            let m = read_tiff_metadata(&t).unwrap();
            assert_eq!(m.orientation(), expect);
        }
        assert_eq!(SourceMetadata::default().orientation(), 1);
    }

    #[test]
    fn accepts_exif_prefix() {
        let mut block = b"Exif\0\0".to_vec();
        block.extend(sample(ByteOrder::LittleEndian));
        let m = SourceMetadata::from_exif_block(&block).unwrap();
        assert!(m.exif.is_some());
    }

    #[test]
    fn bigtiff() {
        for order in both() {
            let u16b = |v: u16| match order {
                ByteOrder::LittleEndian => v.to_le_bytes(),
                ByteOrder::BigEndian => v.to_be_bytes(),
            };
            let u64b = |v: u64| match order {
                ByteOrder::LittleEndian => v.to_le_bytes(),
                ByteOrder::BigEndian => v.to_be_bytes(),
            };
            let mut f = match order {
                ByteOrder::LittleEndian => b"II".to_vec(),
                ByteOrder::BigEndian => b"MM".to_vec(),
            };
            f.extend(u16b(43));
            f.extend(u16b(8));
            f.extend(u16b(0));
            f.extend(u64b(16));
            // IFD at 16: 2 entries.
            f.extend(u64b(2));
            // Orientation SHORT 1 = 3
            f.extend(u16b(0x0112));
            f.extend(u16b(3));
            f.extend(u64b(1));
            let mut v = u16b(3).to_vec();
            v.resize(8, 0);
            f.extend(v);
            // Make ASCII 12 bytes -> out of line at offset 16+8+40+8 = 72
            f.extend(u16b(0x010F));
            f.extend(u16b(2));
            f.extend(u64b(12));
            f.extend(u64b(72));
            f.extend(u64b(0)); // next IFD
            assert_eq!(f.len(), 72);
            f.extend(b"Big Camera!\0");
            let m = read_tiff_metadata(&f).unwrap();
            assert_eq!(m.orientation(), 3);
            assert_eq!(m.ifd0.get(0x010F).unwrap().text().unwrap(), "Big Camera!");
        }
    }

    #[test]
    fn rejects_bad_headers() {
        for bad in [
            &b""[..],
            b"II*\0",
            b"XX*\0\x08\0\0\0",
            b"II\x2b\0\x08\0\0\0",
            b"II*\0\xff\xff\xff\xff",
            b"II*\0\x08\0\0\0",           // IFD count missing
            b"II*\0\x08\0\0\0\x05\0\0\0", // truncated table
        ] {
            let e = read_tiff_metadata(bad).unwrap_err();
            assert_eq!(e.code(), "malformed", "{bad:?}");
        }
    }

    #[test]
    fn rejects_huge_entry_count() {
        let mut f = b"MM\0*\0\0\0\x08".to_vec();
        f.extend(5000u16.to_be_bytes());
        f.resize(8 + 2 + 5000 * 12 + 4, 0);
        assert!(read_tiff_metadata(&f).is_err());
    }

    #[test]
    fn damaged_entries_and_sub_ifds_degrade() {
        let order = ByteOrder::LittleEndian;
        let b = TiffBuilder::new(order);
        let mut t = b.build(
            &[
                b.ascii(0x010F, "Make"),
                b.ascii(0x0110, "A long model name"),
            ],
            Some(&[b.ascii(0x9003, "2024:06:01 18:22:05")]),
            None,
            None,
        );
        // Point Model's value outside the file.
        let model_val = 8 + 2 + 12 + 8;
        t[model_val..model_val + 4].copy_from_slice(&0xFFFF_0000u32.to_le_bytes());
        // Point the Exif IFD into nowhere.
        let exif_ptr = 8 + 2 + 2 * 12 + 8;
        t[exif_ptr..exif_ptr + 4].copy_from_slice(&0x7FFF_FFFFu32.to_le_bytes());
        let m = read_tiff_metadata(&t).unwrap();
        assert_eq!(m.ifd0.get(0x010F).unwrap().text().unwrap(), "Make");
        assert!(m.ifd0.get(0x0110).is_none());
        assert!(m.exif.is_none());
        assert_eq!(m.warnings.len(), 2, "{:?}", m.warnings);
    }

    #[test]
    fn huge_count_overflow_is_dropped() {
        let b = TiffBuilder::new(ByteOrder::BigEndian);
        let mut t = b.build(
            &[b.rational(0x011A, &[(1, 1)]), b.short(0x0112, &[1])],
            None,
            None,
            None,
        );
        // count = 0xFFFFFFFF rationals.
        t[8 + 2 + 4..8 + 2 + 8].copy_from_slice(&[0xFF; 4]);
        let m = read_tiff_metadata(&t).unwrap();
        assert!(m.ifd0.get(0x011A).is_none());
        assert!(m.ifd0.get(0x0112).is_some());
        assert_eq!(m.warnings.len(), 1);
    }

    #[test]
    fn sub_ifd_loops_are_detected() {
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        // Exif pointer that points back at IFD0.
        let t = b.build(
            &[b.long(0x8769, &[8]), b.long(0x8825, &[8])],
            None,
            None,
            None,
        );
        let m = read_tiff_metadata(&t).unwrap();
        assert!(m.exif.is_none() && m.gps.is_none());
        assert_eq!(m.warnings.len(), 2);
        // Exif IFD whose interop pointer points to the Exif IFD itself.
        let mut t = b.build(&[], Some(&[b.short(0x9000, &[1])]), None, Some(&[]));
        let m0 = read_tiff_metadata(&t).unwrap();
        let exif_off = 8 + 2 + 12 + 4;
        assert!(m0.interop.is_some());
        // Exif IFD: count(2) then entries; interop pointer is the 2nd entry.
        let ptr = exif_off + 2 + 12 + 8;
        t[ptr..ptr + 4].copy_from_slice(&(exif_off as u32).to_le_bytes());
        let m = read_tiff_metadata(&t).unwrap();
        assert!(m.exif.is_some() && m.interop.is_none());
    }

    #[test]
    fn invalid_pointer_type_is_a_warning() {
        let b = TiffBuilder::new(ByteOrder::LittleEndian);
        let t = b.build(&[b.ascii(0x8769, "x")], None, None, None);
        let m = read_tiff_metadata(&t).unwrap();
        assert!(m.exif.is_none());
        assert_eq!(m.warnings.len(), 1);
    }

    fn arb_mutations() -> impl Strategy<Value = Vec<(usize, u8)>> {
        prop::collection::vec((0usize..4096, any::<u8>()), 0..16)
    }

    proptest! {
        #[test]
        fn never_panics_on_arbitrary_bytes(data in prop::collection::vec(any::<u8>(), 0..512)) {
            let _ = read_tiff_metadata(&data);
            let mut with_header = b"II*\0\x08\0\0\0".to_vec();
            with_header.extend(&data);
            let _ = read_tiff_metadata(&with_header);
            let mut be = b"MM\0+\0\x08\0\0\0\0\0\0\0\0\0\x10".to_vec();
            be.extend(&data);
            let _ = read_tiff_metadata(&be);
        }

        #[test]
        fn never_panics_on_mutated_tiffs(muts in arb_mutations(), big_endian: bool, cut in 0usize..2048) {
            let order = if big_endian { ByteOrder::BigEndian } else { ByteOrder::LittleEndian };
            let mut t = sample(order);
            for (pos, val) in muts {
                let len = t.len();
                t[pos % len] = val;
            }
            if let Ok(m) = read_tiff_metadata(&t) {
                let _ = m.orientation();
            }
            t.truncate(cut);
            let _ = read_tiff_metadata(&t);
        }
    }
}
