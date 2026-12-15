//! JPEG marker segment insertion.
//!
//! Segments are inserted right after SOI, in this order:
//! APP0 JFIF (only without Exif) | APP1 Exif | APP1 XMP | APP2 ICC... | APP13 IPTC.
//!
//! The encoder output is expected to contain no APPn segments. If it does
//! start with an APP0 segment (JFIF), that segment is kept first (JFIF
//! requires it) and no second JFIF segment is added; any other existing APPn
//! segments are left untouched after ours.

use super::{Density, DensityUnit, PreparedMetadata};
use crate::Error;

pub const SOI: [u8; 2] = [0xFF, 0xD8];
pub const APP0: u8 = 0xE0;
pub const APP1: u8 = 0xE1;
pub const APP2: u8 = 0xE2;
pub const APP13: u8 = 0xED;

/// Largest segment payload: 65535 minus the two length bytes.
pub const MAX_PAYLOAD: usize = 65_533;
pub const EXIF_PREFIX: &[u8] = b"Exif\0\0";
pub const XMP_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
pub const ICC_PREFIX: &[u8] = b"ICC_PROFILE\0";
/// ICC bytes per APP2 chunk: 65533 − 12 (`ICC_PROFILE\0`) − 2 (sequence, count).
pub const ICC_CHUNK: usize = MAX_PAYLOAD - ICC_PREFIX.len() - 2;

fn push_segment(out: &mut Vec<u8>, marker: u8, parts: &[&[u8]]) -> crate::Result<()> {
    let len: usize = parts.iter().map(|p| p.len()).sum();
    if len > MAX_PAYLOAD {
        return Err(Error::Metadata(format!(
            "APP{} segment of {len} bytes exceeds the JPEG limit of {MAX_PAYLOAD}",
            marker - 0xE0
        )));
    }
    out.extend([0xFF, marker]);
    out.extend(((len + 2) as u16).to_be_bytes());
    for p in parts {
        out.extend_from_slice(p);
    }
    Ok(())
}

/// JFIF 1.02 APP0 payload.
pub fn jfif_payload(density: Option<Density>) -> Vec<u8> {
    let (unit, x, y) = match density {
        Some(Density {
            unit: DensityUnit::PerInch,
            x,
            y,
        }) => (1, x, y),
        Some(Density {
            unit: DensityUnit::PerCentimeter,
            x,
            y,
        }) => (2, x, y),
        None => (0, 1, 1),
    };
    let mut p = b"JFIF\0\x01\x02".to_vec();
    p.push(unit);
    p.extend(x.max(1).to_be_bytes());
    p.extend(y.max(1).to_be_bytes());
    p.extend([0, 0]); // no thumbnail
    p
}

/// See the module documentation.
pub fn inject(
    jpeg: &[u8],
    prepared: &PreparedMetadata,
    icc: Option<&[u8]>,
) -> crate::Result<Vec<u8>> {
    if !jpeg.starts_with(&SOI) {
        return Err(Error::Malformed(
            "encoder output does not start with a JPEG SOI marker".into(),
        ));
    }
    let icc = icc.filter(|p| !p.is_empty());
    let mut segments = Vec::new();

    // Keep an existing leading APP0 first.
    let mut rest = &jpeg[2..];
    let mut existing_app0 = None;
    if rest.len() >= 4 && rest[0] == 0xFF && rest[1] == APP0 {
        let len = usize::from(u16::from_be_bytes([rest[2], rest[3]]));
        if len >= 2 && rest.len() >= 2 + len {
            existing_app0 = Some(&rest[..2 + len]);
            rest = &rest[2 + len..];
        }
    }
    if existing_app0.is_none() && prepared.exif.is_none() {
        push_segment(&mut segments, APP0, &[&jfif_payload(prepared.jfif_density)])?;
    }
    if let Some(exif) = &prepared.exif {
        push_segment(&mut segments, APP1, &[EXIF_PREFIX, exif])?;
    }
    if let Some(xmp) = &prepared.xmp {
        push_segment(&mut segments, APP1, &[XMP_PREFIX, xmp])?;
    }
    if let Some(icc) = icc {
        let chunks: Vec<&[u8]> = icc.chunks(ICC_CHUNK).collect();
        let count = u8::try_from(chunks.len()).map_err(|_| {
            Error::Metadata(format!(
                "ICC profile of {} bytes is too large for a JPEG",
                icc.len()
            ))
        })?;
        for (i, chunk) in chunks.iter().enumerate() {
            push_segment(
                &mut segments,
                APP2,
                &[ICC_PREFIX, &[i as u8 + 1, count], chunk],
            )?;
        }
    }
    if let Some(iptc) = &prepared.iptc {
        push_segment(&mut segments, APP13, &[&super::iptc::app13_payload(iptc)])?;
    }

    let mut out = Vec::with_capacity(jpeg.len() + segments.len());
    out.extend(SOI);
    if let Some(app0) = existing_app0 {
        out.extend(app0);
    }
    out.extend(segments);
    out.extend(rest);
    Ok(out)
}

/// Marker segments up to SOS: `(marker, payload)`. For tests and diagnostics.
pub fn read_segments(jpeg: &[u8]) -> crate::Result<Vec<(u8, &[u8])>> {
    let bad = |m: &str| Error::Malformed(format!("JPEG: {m}"));
    if !jpeg.starts_with(&SOI) {
        return Err(bad("missing SOI"));
    }
    let mut pos = 2;
    let mut out = Vec::new();
    loop {
        let header = jpeg
            .get(pos..pos + 4)
            .ok_or_else(|| bad("truncated segment header"))?;
        if header[0] != 0xFF {
            return Err(bad("expected a marker"));
        }
        let marker = header[1];
        let len = usize::from(u16::from_be_bytes([header[2], header[3]]));
        if len < 2 {
            return Err(bad("invalid segment length"));
        }
        let payload = jpeg
            .get(pos + 4..pos + 2 + len)
            .ok_or_else(|| bad("truncated segment"))?;
        out.push((marker, payload));
        if marker == 0xDA {
            return Ok(out);
        }
        pos += 2 + len;
    }
}

/// Reassembles an ICC profile from APP2 chunks.
pub fn extract_icc(jpeg: &[u8]) -> crate::Result<Option<Vec<u8>>> {
    let mut chunks: Vec<(u8, u8, &[u8])> = read_segments(jpeg)?
        .into_iter()
        .filter(|(m, p)| *m == APP2 && p.starts_with(ICC_PREFIX) && p.len() >= 14)
        .map(|(_, p)| (p[12], p[13], &p[14..]))
        .collect();
    if chunks.is_empty() {
        return Ok(None);
    }
    chunks.sort_by_key(|c| c.0);
    let count = chunks[0].1;
    if chunks.len() != usize::from(count)
        || chunks
            .iter()
            .enumerate()
            .any(|(i, c)| usize::from(c.0) != i + 1 || c.1 != count)
    {
        return Err(Error::Malformed("ICC chunks are inconsistent".into()));
    }
    Ok(Some(
        chunks
            .into_iter()
            .flat_map(|c| c.2.iter().copied())
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SOI, DQT stub, SOS stub, EOI: enough for segment-level tests.
    fn fake_jpeg() -> Vec<u8> {
        let mut j = SOI.to_vec();
        j.extend([0xFF, 0xDB, 0x00, 0x04, 0x00, 0x01]);
        j.extend([0xFF, 0xDA, 0x00, 0x02, 0x12, 0x34, 0xFF, 0xD9]);
        j
    }

    #[test]
    fn order_and_layout() {
        let prepared = PreparedMetadata {
            exif: Some(b"II*\0\x08\0\0\0\0\0\0\0\0\0".to_vec()),
            xmp: Some(b"<x/>".to_vec()),
            iptc: Some(b"\x1c\x02\x19\x00\x01a".to_vec()),
            ..Default::default()
        };
        let icc = vec![7u8; 1000];
        let out = inject(&fake_jpeg(), &prepared, Some(&icc)).unwrap();
        let segs = read_segments(&out).unwrap();
        let markers: Vec<u8> = segs.iter().map(|s| s.0).collect();
        assert_eq!(markers, [APP1, APP1, APP2, APP13, 0xDB, 0xDA]);
        assert!(segs[0].1.starts_with(EXIF_PREFIX));
        assert_eq!(&segs[1].1[XMP_PREFIX.len()..], b"<x/>");
        assert_eq!(&segs[2].1[12..14], &[1, 1]);
        assert!(segs[3].1.starts_with(b"Photoshop 3.0\08BIM\x04\x04"));
        assert_eq!(extract_icc(&out).unwrap().unwrap(), icc);
        assert!(out.ends_with(&fake_jpeg()[2..]));
    }

    #[test]
    fn jfif_only_without_exif() {
        let p = PreparedMetadata {
            jfif_density: Some(Density {
                unit: DensityUnit::PerInch,
                x: 300,
                y: 240,
            }),
            ..Default::default()
        };
        let out = inject(&fake_jpeg(), &p, None).unwrap();
        let segs = read_segments(&out).unwrap();
        assert_eq!(segs[0].0, APP0);
        assert_eq!(segs[0].1, b"JFIF\0\x01\x02\x01\x01\x2c\x00\xf0\0\0");
        let out = inject(&fake_jpeg(), &PreparedMetadata::default(), Some(&[])).unwrap();
        assert_eq!(
            read_segments(&out).unwrap()[0].1,
            b"JFIF\0\x01\x02\0\0\x01\0\x01\0\0"
        );
        assert_eq!(read_segments(&out).unwrap().len(), 3);
    }

    #[test]
    fn keeps_existing_app0_first() {
        let mut j = SOI.to_vec();
        j.extend([0xFF, APP0, 0, 16]);
        j.extend(jfif_payload(None));
        j.extend(&fake_jpeg()[2..]);
        let p = PreparedMetadata {
            exif: Some(b"II*\0\x08\0\0\0\0\0\0\0\0\0".to_vec()),
            ..Default::default()
        };
        let out = inject(&j, &p, None).unwrap();
        let markers: Vec<u8> = read_segments(&out).unwrap().iter().map(|s| s.0).collect();
        assert_eq!(markers, [APP0, APP1, 0xDB, 0xDA]);
        let out = inject(&j, &PreparedMetadata::default(), None).unwrap();
        assert_eq!(out, j, "no second JFIF segment");
    }

    #[test]
    fn icc_chunking() {
        for len in [ICC_CHUNK, ICC_CHUNK + 1, 3 * ICC_CHUNK + 17] {
            let icc: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
            let out = inject(&fake_jpeg(), &PreparedMetadata::default(), Some(&icc)).unwrap();
            let segs = read_segments(&out).unwrap();
            let n = segs.iter().filter(|s| s.0 == APP2).count();
            assert_eq!(n, len.div_ceil(ICC_CHUNK));
            assert!(segs.iter().all(|s| s.1.len() <= MAX_PAYLOAD));
            assert_eq!(extract_icc(&out).unwrap().unwrap(), icc);
        }
        let huge = vec![0u8; 256 * ICC_CHUNK];
        assert_eq!(
            inject(&fake_jpeg(), &PreparedMetadata::default(), Some(&huge))
                .unwrap_err()
                .code(),
            "metadata"
        );
    }

    #[test]
    fn errors() {
        assert_eq!(
            inject(b"\x89PNG", &PreparedMetadata::default(), None)
                .unwrap_err()
                .code(),
            "malformed"
        );
        assert_eq!(
            inject(b"", &PreparedMetadata::default(), None)
                .unwrap_err()
                .code(),
            "malformed"
        );
        let p = PreparedMetadata {
            exif: Some(vec![0; MAX_PAYLOAD]),
            ..Default::default()
        };
        assert_eq!(
            inject(&fake_jpeg(), &p, None).unwrap_err().code(),
            "metadata"
        );
        let p = PreparedMetadata {
            exif: Some(vec![0; MAX_PAYLOAD - 6]),
            ..Default::default()
        };
        assert!(inject(&fake_jpeg(), &p, None).is_ok());
    }
}
