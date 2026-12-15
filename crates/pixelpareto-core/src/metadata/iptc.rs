//! IPTC-IIM records: validation, location filtering, and extraction from
//! Photoshop image resource blocks.
//!
//! IIM is a flat list of datasets, each `0x1C record dataset length(u16 BE)
//! data`. Extended-length datasets (length with the high bit set) are not
//! used by photo software for metadata and are rejected. Zero bytes after the
//! last dataset (TIFF writers pad tag 33723 to a multiple of 4) are ignored.

/// Datasets describing *where* the photo was taken (record 2): content
/// location code/name, city, sublocation, province/state, country code and
/// country name. The first two are outside the photographic allowlist.
pub const LOCATION_DATASETS: [u8; 7] = [26, 27, 90, 92, 95, 100, 101];

/// Creator and copyright datasets (record 2), the "copyright" switch:
/// By-line, By-line Title, Credit, Source, Copyright Notice and Contact
/// (like `Iptc4xmpCore:CreatorContactInfo` in XMP).
pub const COPYRIGHT_DATASETS: [u8; 6] = [80, 85, 110, 115, 116, 118];

/// Photoshop image resource ID that holds IPTC-IIM.
pub const IRB_IPTC: u16 = 0x0404;

/// One IIM dataset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dataset<'a> {
    pub record: u8,
    pub dataset: u8,
    pub data: &'a [u8],
}

/// Splits IIM bytes into datasets. Errors describe the first problem found.
pub fn parse(iim: &[u8]) -> Result<Vec<Dataset<'_>>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < iim.len() {
        if iim[pos] != 0x1C {
            if iim[pos..].iter().all(|&b| b == 0) {
                break;
            }
            return Err(format!(
                "unexpected byte 0x{:02X} at offset {pos}",
                iim[pos]
            ));
        }
        let header = iim.get(pos..pos + 5).ok_or("truncated dataset header")?;
        let (record, dataset) = (header[1], header[2]);
        let len = u16::from_be_bytes([header[3], header[4]]);
        if len & 0x8000 != 0 {
            return Err(format!(
                "extended-length dataset {record}:{dataset} is not supported"
            ));
        }
        let start = pos + 5;
        let data = iim
            .get(start..start + usize::from(len))
            .ok_or("truncated dataset")?;
        out.push(Dataset {
            record,
            dataset,
            data,
        });
        pos = start + usize::from(len);
    }
    if out.is_empty() {
        return Err("no datasets".into());
    }
    Ok(out)
}

/// Which datasets [`filter`] keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IptcPolicy {
    /// The `iptc` switch: descriptive datasets other than creator and
    /// copyright. When off, only [`COPYRIGHT_DATASETS`] can survive.
    pub iptc: bool,
    /// Textual location (only together with `iptc`).
    pub location: bool,
    /// [`COPYRIGHT_DATASETS`], whatever `iptc` says.
    pub copyright: bool,
}

/// Result of [`filter`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Filtered {
    /// Re-serialized records, `None` when nothing but the envelope remains.
    pub records: Option<Vec<u8>>,
    /// The source had textual location datasets.
    pub had_location: bool,
    /// Location datasets were removed.
    pub removed_location: bool,
    /// Object preview format, version or image data was discarded.
    pub removed_preview: bool,
    /// The source had creator or copyright datasets.
    pub had_copyright: bool,
    /// Creator or copyright datasets were written.
    pub copyright_written: bool,
    /// The source had other datasets with content (anything but markers
    /// and creator/copyright).
    pub had_other: bool,
    /// Other datasets with content were written.
    pub other_written: bool,
}

/// Keep only descriptive datasets and their encoding/version markers.
/// Opaque records can contain other images with their own private metadata.
pub fn filter(iim: &[u8], policy: &IptcPolicy) -> Result<Filtered, String> {
    let datasets = parse(iim)?;
    let is_location = |d: &Dataset| d.record == 2 && LOCATION_DATASETS.contains(&d.dataset);
    let is_copyright = |d: &Dataset| d.record == 2 && COPYRIGHT_DATASETS.contains(&d.dataset);
    let had_location = datasets.iter().any(is_location);
    let had_copyright = datasets.iter().any(is_copyright);
    let is_marker = |d: &Dataset| d.record == 1 || (d.record == 2 && d.dataset == 0);
    let is_other = |d: &Dataset| !is_marker(d) && !is_copyright(d);
    let had_other = datasets.iter().any(is_other);
    let mut other_written = false;
    let mut out = Vec::with_capacity(iim.len());
    let mut has_content = false;
    let mut copyright_written = false;
    let mut removed_preview = false;
    let mut removed_location = false;
    for d in &datasets {
        let keep = match (d.record, d.dataset) {
            // Coded character set and record version: needed to read
            // whatever else is kept.
            (1, 90) | (2, 0) => true,
            (2, 80 | 85 | 110 | 115 | 116 | 118) => policy.copyright,
            (2, 5 | 15 | 20 | 25 | 40 | 55 | 60 | 62 | 63 | 103 | 105 | 120 | 122) => policy.iptc,
            (2, 90 | 92 | 95 | 100 | 101) => policy.iptc && policy.location,
            (2, 200..=202) => {
                removed_preview = true;
                false
            }
            _ => false,
        };
        if !keep {
            removed_location |= is_location(d);
            continue;
        }
        // 1:xx (envelope) and 2:00 (record version) alone carry no metadata.
        if d.record == 2 && d.dataset != 0 {
            has_content = true;
            copyright_written |= is_copyright(d);
            other_written |= is_other(d);
        }
        out.extend([0x1C, d.record, d.dataset]);
        out.extend((d.data.len() as u16).to_be_bytes());
        out.extend(d.data);
    }
    Ok(Filtered {
        records: has_content.then_some(out),
        had_location,
        removed_location,
        removed_preview,
        had_copyright,
        copyright_written,
        had_other,
        other_written,
    })
}

/// Finds the IPTC-IIM resource (0x0404) in a Photoshop image resource block
/// (TIFF tag 34377 or the body of a JPEG APP13 after `Photoshop 3.0\0`).
pub fn iptc_from_photoshop_irb(irb: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let mut pos = 0usize;
    while pos < irb.len() {
        // Trailing padding.
        if irb[pos..].iter().all(|&b| b == 0) {
            break;
        }
        let sig = irb.get(pos..pos + 4).ok_or("truncated resource header")?;
        if sig != b"8BIM" {
            return Err(format!("unexpected resource signature at offset {pos}"));
        }
        let id = irb
            .get(pos + 4..pos + 6)
            .ok_or("truncated resource header")?;
        let id = u16::from_be_bytes([id[0], id[1]]);
        let name_len = usize::from(*irb.get(pos + 6).ok_or("truncated resource name")?);
        // Pascal string (length byte + text) padded to an even size.
        let name_total = (1 + name_len + 1) & !1;
        let size_pos = pos + 6 + name_total;
        let size = irb
            .get(size_pos..size_pos + 4)
            .ok_or("truncated resource size")?;
        let size = u32::from_be_bytes([size[0], size[1], size[2], size[3]]) as usize;
        let data_pos = size_pos + 4;
        let data = irb
            .get(data_pos..data_pos.checked_add(size).ok_or("resource size overflow")?)
            .ok_or("truncated resource data")?;
        if id == IRB_IPTC {
            return Ok((!data.is_empty()).then(|| data.to_vec()));
        }
        pos = data_pos + size + (size & 1);
    }
    Ok(None)
}

/// Wraps IIM records in the payload of a JPEG APP13 segment:
/// `Photoshop 3.0\0` + one 8BIM 0x0404 resource with an empty name.
pub fn app13_payload(iim: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(iim.len() + 27);
    out.extend(b"Photoshop 3.0\0");
    out.extend(b"8BIM");
    out.extend(IRB_IPTC.to_be_bytes());
    out.extend([0, 0]); // empty Pascal name, padded to even length
    out.extend((iim.len() as u32).to_be_bytes());
    out.extend(iim);
    if iim.len() % 2 == 1 {
        out.push(0);
    }
    out
}

/// APP13 overhead around the IIM bytes (without the possible pad byte).
pub const APP13_OVERHEAD: usize = 14 + 4 + 2 + 2 + 4;

#[cfg(test)]
pub(crate) fn dataset(record: u8, dataset: u8, data: &[u8]) -> Vec<u8> {
    let mut v = vec![0x1C, record, dataset];
    v.extend((data.len() as u16).to_be_bytes());
    v.extend(data);
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn on(location: bool) -> IptcPolicy {
        IptcPolicy {
            iptc: true,
            location,
            copyright: true,
        }
    }

    fn sample() -> Vec<u8> {
        [
            dataset(1, 90, b"\x1b%G"),
            dataset(2, 0, &[0, 4]),
            dataset(2, 25, b"Lighthouse"),
            dataset(2, 25, b"Coast"),
            dataset(2, 80, b"Erika Example"),
            dataset(2, 90, b"Exampletown"),
            dataset(2, 92, b"Harbour"),
            dataset(2, 95, b"Northshire"),
            dataset(2, 100, b"XXA"),
            dataset(2, 101, b"Examplestan"),
            dataset(2, 116, b"(c) 2024 Erika Example"),
        ]
        .concat()
    }

    #[test]
    fn keeps_everything_with_location() {
        let s = sample();
        let f = filter(&s, &on(true)).unwrap();
        assert_eq!(f.records.as_deref(), Some(&s[..]));
        assert!(f.had_location && !f.removed_location);
    }

    #[test]
    fn drops_location_datasets() {
        let f = filter(&sample(), &on(false)).unwrap();
        let recs = f.records.unwrap();
        let ds = parse(&recs).unwrap();
        assert_eq!(ds.len(), 6);
        assert!(
            ds.iter()
                .all(|d| d.record != 2 || !LOCATION_DATASETS.contains(&d.dataset))
        );
        assert!(f.removed_location);
    }

    #[test]
    fn only_descriptive_datasets_survive_even_with_location() {
        let mut iim = sample();
        for (record, id) in [
            (1, 5),
            (2, 10),
            (2, 26),
            (2, 27),
            (2, 200),
            (2, 201),
            (2, 202),
            (3, 25),
        ] {
            iim.extend(dataset(record, id, b"discard"));
        }
        let f = filter(&iim, &on(true)).unwrap();
        assert_eq!(f.records.unwrap(), sample());
        assert!(f.removed_preview && f.removed_location);
        let f = filter(&dataset(2, 202, b"preview"), &on(false)).unwrap();
        assert!(f.removed_preview && f.records.is_none());
    }

    #[test]
    fn copyright_follows_its_own_switch() {
        let s = sample();
        let kept = |p: IptcPolicy| {
            let f = filter(&s, &p).unwrap();
            let ids: Vec<(u8, u8)> = f
                .records
                .as_deref()
                .map(|r| {
                    parse(r)
                        .unwrap()
                        .iter()
                        .map(|d| (d.record, d.dataset))
                        .collect()
                })
                .unwrap_or_default();
            (ids, f)
        };
        // IPTC off, copyright on: envelope, version and the copyright datasets.
        let (ids, f) = kept(IptcPolicy {
            iptc: false,
            location: true,
            copyright: true,
        });
        assert_eq!(ids, [(1, 90), (2, 0), (2, 80), (2, 116)]);
        assert!(f.had_copyright && f.copyright_written);
        assert!(f.had_other && !f.other_written);
        // IPTC on, copyright off: everything else, no By-line or notice.
        let (ids, f) = kept(IptcPolicy {
            copyright: false,
            ..on(true)
        });
        assert!(
            !ids.contains(&(2, 80)) && !ids.contains(&(2, 116)),
            "{ids:?}"
        );
        assert!(ids.contains(&(2, 25)) && ids.contains(&(2, 90)));
        assert!(f.had_copyright && !f.copyright_written);
        // Both off: nothing but markers, so no records.
        let (ids, f) = kept(IptcPolicy {
            iptc: false,
            location: true,
            copyright: false,
        });
        assert!(ids.is_empty() && f.records.is_none());
        // All six copyright datasets.
        let all = [
            dataset(2, 25, b"keyword"),
            dataset(2, 80, b"Erika Example"),
            dataset(2, 85, b"Photographer"),
            dataset(2, 110, b"Example Agency"),
            dataset(2, 115, b"Example Archive"),
            dataset(2, 116, b"(c) 2024 Erika Example"),
            dataset(2, 118, b"contact"),
        ]
        .concat();
        let f = filter(
            &all,
            &IptcPolicy {
                iptc: false,
                location: false,
                copyright: true,
            },
        )
        .unwrap();
        let keyword = dataset(2, 25, b"keyword").len();
        assert_eq!(f.records.unwrap(), all[keyword..]);
        let f = filter(
            &all,
            &IptcPolicy {
                copyright: false,
                ..on(false)
            },
        )
        .unwrap();
        assert_eq!(f.records.unwrap(), dataset(2, 25, b"keyword"));
    }

    #[test]
    fn tolerates_zero_padding() {
        let mut s = sample();
        s.extend([0, 0, 0]);
        assert_eq!(parse(&s).unwrap().len(), 11);
        let f = filter(&s, &on(true)).unwrap();
        assert_eq!(f.records.unwrap(), sample());
    }

    #[test]
    fn envelope_only_is_empty() {
        let s = [
            dataset(1, 90, b"\x1b%G"),
            dataset(2, 0, &[0, 4]),
            dataset(2, 90, b"X"),
        ]
        .concat();
        assert_eq!(filter(&s, &on(false)).unwrap().records, None);
    }

    #[test]
    fn rejects_malformed() {
        assert!(parse(b"").is_err());
        assert!(parse(b"\x1c\x02").is_err());
        assert!(parse(b"\x1c\x02\x19\x00\x05abc").is_err());
        assert!(parse(b"\x1c\x02\x19\x80\x04\0\0\0\x01x").is_err());
        assert!(parse(b"garbage").is_err());
        let mut s = sample();
        s.extend(b"\x01");
        assert!(parse(&s).is_err());
    }

    #[test]
    fn irb_extraction() {
        let iim = sample();
        let mut irb = Vec::new();
        // Another resource first, with a name of odd total length and odd data.
        irb.extend(b"8BIM\x03\xed\x03abc");
        irb.extend(3u32.to_be_bytes());
        irb.extend([1, 2, 3, 0]);
        irb.extend(&app13_payload(&iim)[14..]);
        assert_eq!(iptc_from_photoshop_irb(&irb).unwrap(), Some(iim));
        assert_eq!(
            iptc_from_photoshop_irb(b"8BIM\x03\xed\0\0\0\0\0\0").unwrap(),
            None
        );
        assert!(iptc_from_photoshop_irb(b"8BIM\x04\x04\0\0\0\0\0\x09ab").is_err());
        assert!(iptc_from_photoshop_irb(b"XXXX").is_err());
        assert!(iptc_from_photoshop_irb(b"8BIM\x04\x04\0\0\xff\xff\xff\xff").is_err());
    }

    #[test]
    fn app13_layout() {
        let p = app13_payload(b"\x1c\x02\x19\x00\x00");
        assert_eq!(&p[..14], b"Photoshop 3.0\0");
        assert_eq!(&p[14..18], b"8BIM");
        assert_eq!(&p[18..20], &[4, 4]);
        assert_eq!(&p[20..22], &[0, 0]);
        assert_eq!(&p[22..26], &5u32.to_be_bytes());
        assert_eq!(p.len(), APP13_OVERHEAD + 5 + 1);
    }

    proptest! {
        #[test]
        fn never_panics(data in prop::collection::vec(any::<u8>(), 0..256), iptc: bool, location: bool, copyright: bool) {
            let _ = filter(&data, &IptcPolicy { iptc, location, copyright });
            let _ = iptc_from_photoshop_irb(&data);
            let mut irb = b"8BIM\x04\x04".to_vec();
            irb.extend(&data);
            let _ = iptc_from_photoshop_irb(&irb);
        }
    }
}
