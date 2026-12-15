//! Namespace-aware XMP filter.
//!
//! The packet is tokenized with quick-xml; properties are identified by
//! namespace *URI* and local name (never by prefix), whether they are
//! written as attributes of a top-level `rdf:Description` or as child
//! elements of it. Removing or changing a property is done by editing the
//! original text, so everything that is kept stays byte-for-byte as it was
//! (formatting, comments, ordering, unknown namespaces).
//!
//! The result is wrapped in a fresh, unpadded `<?xpacket?>` envelope and is
//! guaranteed to fit one JPEG APP1 segment; Extended XMP is never produced.

use quick_xml::events::Event;
use quick_xml::name::{QName, ResolveResult};
use quick_xml::reader::NsReader;

/// Largest packet that fits one APP1 segment: 65535 − 2 (length) − 29
/// (`http://ns.adobe.com/xap/1.0/\0`) − 2 bytes of slack.
pub const MAX_XMP_PACKET: usize = 65_502;

pub const PACKET_HEADER: &str = "<?xpacket begin=\"\u{FEFF}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n";
pub const PACKET_TRAILER: &str = "\n<?xpacket end=\"w\"?>";

pub mod ns {
    pub const RDF: &[u8] = b"http://www.w3.org/1999/02/22-rdf-syntax-ns#";
    pub const TIFF: &[u8] = b"http://ns.adobe.com/tiff/1.0/";
    pub const EXIF: &[u8] = b"http://ns.adobe.com/exif/1.0/";
    pub const EXIF_EX: &[u8] = b"http://cipa.jp/exif/1.0/";
    pub const AUX: &[u8] = b"http://ns.adobe.com/exif/1.0/aux/";
    pub const CRS: &[u8] = b"http://ns.adobe.com/camera-raw-settings/1.0/";
    pub const CRSS: &[u8] = b"http://ns.adobe.com/camera-raw-saved-settings/1.0/";
    pub const XMP: &[u8] = b"http://ns.adobe.com/xap/1.0/";
    pub const XMP_MM: &[u8] = b"http://ns.adobe.com/xap/1.0/mm/";
    pub const XMP_NOTE: &[u8] = b"http://ns.adobe.com/xmp/note/";
    pub const PHOTOSHOP: &[u8] = b"http://ns.adobe.com/photoshop/1.0/";
    pub const IPTC_CORE: &[u8] = b"http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/";
    pub const IPTC_EXT: &[u8] = b"http://iptc.org/std/Iptc4xmpExt/2008-02-29/";
}

/// Which properties to keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct XmpPolicy {
    /// Camera/capture mirrors (`tiff:Make/Model`, `exif:*`, `exifEX:*`, `aux:*`).
    pub exif: bool,
    /// GPS coordinates and textual location.
    pub location: bool,
    pub serial_numbers: bool,
    /// `crs:*`, `xmpMM:History/DerivedFrom/Ingredients/Pantry`, `photoshop:DocumentAncestors`.
    pub edit_history: bool,
    /// `tiff:XResolution/YResolution/ResolutionUnit`.
    pub dpi: bool,
    /// Pixels were converted to sRGB: `photoshop:ICCProfile` is removed and
    /// `exif:ColorSpace` set to 1.
    pub converted_to_srgb: bool,
}

/// Kinds of sensitive or optional data, for reporting.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Categories {
    /// GPS coordinates (`exif:GPSLatitude` / `exif:GPSLongitude`).
    pub gps: bool,
    /// Textual location (city, country, location structures).
    pub location_names: bool,
    pub serials: bool,
    pub history: bool,
    /// Camera/capture mirrors.
    pub camera: bool,
}

/// Outcome of [`filter`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct XmpResult {
    /// The packet to write, `None` when nothing is written.
    pub packet: Option<Vec<u8>>,
    /// What the source packet contained (only valid when it could be parsed).
    pub found: Categories,
    /// What was removed from the written packet.
    pub removed: Categories,
    /// The written packet contains GPS coordinates.
    pub gps_written: bool,
    pub warnings: Vec<String>,
}

/// Classification of one top-level property.
#[derive(Debug, Clone, Copy, Default)]
struct Class {
    storage: bool,
    gps: bool,
    gps_coordinate: bool,
    location_name: bool,
    serial: bool,
    history: bool,
    camera: bool,
    resolution: bool,
    profile_name: bool,
    extended_pointer: bool,
    orientation: bool,
    color_space: bool,
}

fn classify(ns: &[u8], local: &[u8]) -> Class {
    let mut c = Class::default();
    let is = |n: &[u8], names: &[&[u8]]| ns == n && names.contains(&local);
    c.storage = is(
        ns::TIFF,
        &[
            b"ImageWidth",
            b"ImageLength",
            b"BitsPerSample",
            b"Compression",
            b"PhotometricInterpretation",
            b"SamplesPerPixel",
            b"PlanarConfiguration",
            b"YCbCrSubSampling",
        ],
    ) || is(ns::EXIF, &[b"PixelXDimension", b"PixelYDimension"])
        // Embedded preview JPEGs (base64): stale after conversion and
        // redundant; viewers build their own previews from the image.
        || is(ns::XMP, &[b"Thumbnails"]);
    c.gps = ns == ns::EXIF && local.starts_with(b"GPS");
    c.gps_coordinate = is(ns::EXIF, &[b"GPSLatitude", b"GPSLongitude"]);
    c.location_name = is(ns::PHOTOSHOP, &[b"City", b"State", b"Country"])
        || is(ns::IPTC_CORE, &[b"Location", b"CountryCode"])
        || is(ns::IPTC_EXT, &[b"LocationCreated", b"LocationShown"]);
    c.serial = is(ns::AUX, &[b"SerialNumber", b"LensSerialNumber"])
        || is(ns::EXIF_EX, &[b"BodySerialNumber", b"LensSerialNumber"]);
    c.history = ns == ns::CRS
        || ns == ns::CRSS
        || is(
            ns::XMP_MM,
            &[b"History", b"DerivedFrom", b"Ingredients", b"Pantry"],
        )
        || is(ns::PHOTOSHOP, &[b"DocumentAncestors"]);
    c.camera =
        is(ns::TIFF, &[b"Make", b"Model"]) || ns == ns::EXIF || ns == ns::EXIF_EX || ns == ns::AUX;
    c.resolution = is(
        ns::TIFF,
        &[b"XResolution", b"YResolution", b"ResolutionUnit"],
    );
    c.profile_name = is(ns::PHOTOSHOP, &[b"ICCProfile"]);
    c.extended_pointer = is(ns::XMP_NOTE, &[b"HasExtendedXMP"]);
    c.orientation = is(ns::TIFF, &[b"Orientation"]);
    c.color_space = is(ns::EXIF, &[b"ColorSpace"]);
    c
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Keep,
    Remove,
    SetOne,
}

/// Bookkeeping of one filter pass.
#[derive(Default)]
struct Stats {
    found: Categories,
    removed: Categories,
    gps_written: bool,
}

impl Stats {
    fn decide(&mut self, c: Class, p: &XmpPolicy) -> Action {
        let f = &mut self.found;
        f.gps |= c.gps_coordinate;
        f.location_names |= c.location_name;
        f.serials |= c.serial;
        f.history |= c.history;
        f.camera |= c.camera;

        let rm_gps = c.gps && (!p.location || !p.exif);
        let rm_loc = c.location_name && !p.location;
        let rm_serial = c.serial && (!p.serial_numbers || !p.exif);
        let rm_history = c.history && !p.edit_history;
        let rm_camera = c.camera && !p.exif;
        let remove = c.storage
            || c.extended_pointer
            || rm_gps
            || rm_loc
            || rm_serial
            || rm_history
            || rm_camera
            || (c.resolution && !p.dpi)
            || (c.profile_name && p.converted_to_srgb);
        if remove {
            let r = &mut self.removed;
            r.gps |= c.gps_coordinate;
            r.location_names |= rm_loc;
            r.serials |= c.serial;
            r.history |= rm_history;
            r.camera |= rm_camera;
            return Action::Remove;
        }
        self.gps_written |= c.gps_coordinate;
        if c.orientation || (c.color_space && p.converted_to_srgb) {
            Action::SetOne
        } else {
            Action::Keep
        }
    }
}

/// Element roles while walking the tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    Rdf,
    TopDescription,
    /// A property element; `Some(start)` when its content is to be replaced by "1".
    Property(Option<usize>),
    Other,
}

/// Byte span of one attribute inside a start tag.
struct Attr {
    /// Leading whitespace through the closing quote.
    full: (usize, usize),
    name: (usize, usize),
    value: (usize, usize),
}

/// Splits the attributes of a raw start tag (`<name a="v" ...>` or `.../>`).
/// `base` is the tag's offset in the document.
fn scan_attributes(tag: &[u8], base: usize) -> Option<Vec<Attr>> {
    let ws = |b: u8| matches!(b, b' ' | b'\t' | b'\r' | b'\n');
    let mut i = 1;
    while i < tag.len() && !ws(tag[i]) && tag[i] != b'/' && tag[i] != b'>' {
        i += 1;
    }
    let mut out = Vec::new();
    loop {
        let ws_start = i;
        while i < tag.len() && ws(tag[i]) {
            i += 1;
        }
        match tag.get(i)? {
            b'/' | b'>' => return Some(out),
            _ if i == ws_start => return None,
            _ => {}
        }
        let name_start = i;
        while i < tag.len() && !ws(tag[i]) && tag[i] != b'=' {
            i += 1;
        }
        let name_end = i;
        while i < tag.len() && ws(tag[i]) {
            i += 1;
        }
        if *tag.get(i)? != b'=' {
            return None;
        }
        i += 1;
        while i < tag.len() && ws(tag[i]) {
            i += 1;
        }
        let quote = *tag.get(i)?;
        if quote != b'"' && quote != b'\'' {
            return None;
        }
        let value_start = i + 1;
        let value_end = value_start + tag.get(value_start..)?.iter().position(|&b| b == quote)?;
        i = value_end + 1;
        out.push(Attr {
            full: (base + ws_start, base + i),
            name: (base + name_start, base + name_end),
            value: (base + value_start, base + value_end),
        });
    }
}

fn namespace<'a>(r: &'a ResolveResult) -> Result<&'a [u8], String> {
    match r {
        ResolveResult::Bound(n) => Ok(n.as_ref().as_bytes()),
        ResolveResult::Unbound => Ok(b""),
        ResolveResult::Unknown(p) => Err(format!("undeclared namespace prefix '{p}'")),
    }
}

/// Start of the whitespace run that ends at `pos`.
fn whitespace_before(text: &[u8], mut pos: usize) -> usize {
    while pos > 0 && matches!(text[pos - 1], b' ' | b'\t' | b'\r' | b'\n') {
        pos -= 1;
    }
    pos
}

/// One filtering pass over `text`. Returns the packet body (without
/// envelope) and what happened.
fn filter_once(text: &str, policy: &XmpPolicy) -> Result<(String, Stats), String> {
    let bytes = text.as_bytes();
    let mut reader = NsReader::from_str(text);
    let mut stats = Stats::default();
    let mut stack: Vec<Role> = Vec::new();
    let mut edits: Vec<(usize, usize, &'static str)> = Vec::new();
    // Depth (stack length before push) and start of a property being removed.
    let mut removing: Option<(usize, usize)> = None;
    let mut saw_rdf = false;

    loop {
        let start = usize::try_from(reader.buffer_position()).map_err(|e| e.to_string())?;
        let event = reader.read_event().map_err(|e| format!("XML error: {e}"))?;
        let end = usize::try_from(reader.buffer_position()).map_err(|e| e.to_string())?;
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let empty = matches!(event, Event::Empty(_));
                if bytes.get(start) != Some(&b'<') || end > bytes.len() {
                    return Err("unexpected tokenizer position".into());
                }
                let (res, local) = reader.resolver().resolve_element(e.name());
                let ns = namespace(&res)?;
                let local = local.as_ref().as_bytes();
                if removing.is_some() {
                    if !empty {
                        stack.push(Role::Other);
                    }
                    continue;
                }
                let parent = stack.last().copied();
                let role = match parent {
                    None | Some(Role::Other) if ns == ns::RDF && local == b"RDF" => {
                        saw_rdf = true;
                        Role::Rdf
                    }
                    Some(Role::Rdf) if ns == ns::RDF && local == b"Description" => {
                        let attrs = scan_attributes(&bytes[start..end], start)
                            .ok_or("unparsable attributes")?;
                        for a in attrs {
                            let name = text.get(a.name.0..a.name.1).ok_or("bad attribute")?;
                            let name_bytes = name.as_bytes();
                            if name_bytes == b"xmlns" || name_bytes.starts_with(b"xmlns:") {
                                continue;
                            }
                            let (r, attr_local) = reader.resolver().resolve_attribute(QName(name));
                            let attr_ns = namespace(&r)?;
                            if attr_ns == ns::RDF {
                                continue;
                            }
                            match stats
                                .decide(classify(attr_ns, attr_local.as_ref().as_bytes()), policy)
                            {
                                Action::Keep => {}
                                Action::Remove => edits.push((a.full.0, a.full.1, "")),
                                Action::SetOne => edits.push((a.value.0, a.value.1, "1")),
                            }
                        }
                        Role::TopDescription
                    }
                    Some(Role::TopDescription) => match stats.decide(classify(ns, local), policy) {
                        Action::Remove => {
                            let from = whitespace_before(bytes, start);
                            if empty {
                                edits.push((from, end, ""));
                            } else {
                                removing = Some((stack.len(), from));
                            }
                            Role::Other
                        }
                        Action::SetOne if !empty => Role::Property(Some(end)),
                        _ => Role::Property(None),
                    },
                    _ => Role::Other,
                };
                if !empty {
                    stack.push(role);
                }
            }
            Event::End(_) => {
                let role = stack.pop().ok_or("unbalanced end tag")?;
                if let Some((depth, from)) = removing {
                    if stack.len() == depth {
                        edits.push((from, end, ""));
                        removing = None;
                    }
                } else if let Role::Property(Some(content_start)) = role {
                    edits.push((content_start, start, "1"));
                }
            }
            Event::PI(_) | Event::Decl(_) if stack.is_empty() => {
                // Old packet wrapper / XML declaration: a new envelope is written.
                edits.push((start, end, ""));
            }
            Event::DocType(_) => return Err("DOCTYPE is not allowed in XMP".into()),
            Event::Eof => break,
            _ => {}
        }
    }
    if !stack.is_empty() {
        return Err("unclosed elements".into());
    }
    if !saw_rdf {
        return Err("no rdf:RDF element".into());
    }

    edits.sort_by_key(|e| e.0);
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for (from, to, replacement) in edits {
        if from < cursor || to < from {
            return Err("overlapping edits".into());
        }
        out.push_str(text.get(cursor..from).ok_or("edit splits a character")?);
        out.push_str(replacement);
        cursor = to;
    }
    out.push_str(text.get(cursor..).ok_or("edit splits a character")?);
    let body = out.trim().to_string();
    check_well_formed(&body)?;
    Ok((body, stats))
}

/// Cheap re-parse of our own output.
fn check_well_formed(text: &str) -> Result<(), String> {
    let mut reader = NsReader::from_str(text);
    let mut depth = 0usize;
    loop {
        match reader.read_resolved_event() {
            Ok((ResolveResult::Unknown(p), _)) => return Err(format!("undeclared prefix '{p}'")),
            Ok((_, Event::Start(_))) => depth += 1,
            Ok((_, Event::End(_))) => depth = depth.checked_sub(1).ok_or("unbalanced")?,
            Ok((_, Event::Eof)) => break,
            Ok(_) => {}
            Err(e) => return Err(format!("filtered XMP is not well-formed: {e}")),
        }
    }
    if depth != 0 {
        return Err("filtered XMP is not well-formed".into());
    }
    Ok(())
}

fn wrap(body: &str) -> Vec<u8> {
    let mut v = Vec::with_capacity(PACKET_HEADER.len() + body.len() + PACKET_TRAILER.len());
    v.extend(PACKET_HEADER.as_bytes());
    v.extend(body.as_bytes());
    v.extend(PACKET_TRAILER.as_bytes());
    v
}

/// Filters an XMP packet according to `policy`. Never fails: malformed or
/// oversized packets are dropped with a warning.
pub fn filter(packet: &[u8], policy: &XmpPolicy) -> XmpResult {
    let mut result = XmpResult::default();
    let mut raw = packet.strip_prefix("\u{FEFF}".as_bytes()).unwrap_or(packet);
    while let [rest @ .., 0] = raw {
        raw = rest;
    }
    let Ok(text) = std::str::from_utf8(raw) else {
        result
            .warnings
            .push("XMP is not valid UTF-8; XMP not written".into());
        return result;
    };
    let (body, stats) = match filter_once(text, policy) {
        Ok(v) => v,
        Err(problem) => {
            result
                .warnings
                .push(format!("XMP is malformed ({problem}); XMP not written"));
            return result;
        }
    };
    result.found = stats.found;
    let (mut body, mut stats) = (body, stats);
    if wrap(&body).len() > MAX_XMP_PACKET && policy.edit_history {
        let stricter = XmpPolicy {
            edit_history: false,
            ..*policy
        };
        match filter_once(text, &stricter) {
            Ok((b, s)) => {
                result
                    .warnings
                    .push("XMP larger than 64 KB: edit history dropped".to_string());
                (body, stats) = (b, s);
            }
            Err(problem) => {
                result
                    .warnings
                    .push(format!("XMP is malformed ({problem}); XMP not written"));
                return result;
            }
        }
    }
    let packet = wrap(&body);
    if packet.len() > MAX_XMP_PACKET {
        result.warnings.push(format!(
            "XMP is {} KB even after filtering; a JPEG holds at most 64 KB: XMP not written",
            packet.len() / 1024
        ));
        return result;
    }
    result.removed = stats.removed;
    result.gps_written = stats.gps_written;
    result.packet = Some(packet);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const ALL_ON: XmpPolicy = XmpPolicy {
        exif: true,
        location: true,
        serial_numbers: true,
        edit_history: true,
        dpi: true,
        converted_to_srgb: false,
    };
    const DEFAULTS: XmpPolicy = XmpPolicy {
        location: false,
        serial_numbers: false,
        edit_history: false,
        ..ALL_ON
    };

    /// Lightroom-style packet: attribute form plus element form, with prefixes
    /// that differ from the usual ones for some namespaces.
    const LR: &str = r#"<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:tiff="http://ns.adobe.com/tiff/1.0/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
    xmlns:ps="http://ns.adobe.com/photoshop/1.0/"
    xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
    xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/"
    xmlns:cr="http://ns.adobe.com/camera-raw-settings/1.0/"
   xmp:Rating="4"
   tiff:Make="Fictional"
   tiff:Model="Fictional FX-1"
   tiff:ImageWidth="6000"
   tiff:Orientation="6"
   exif:PixelXDimension='6000'
   exif:GPSLatitude="52,30.0N"
   exif:GPSLongitude="13,24.0E"
   exif:ExposureTime="1/250"
   aux:SerialNumber="SN-BODY-42"
   aux:Lens="Fictional 35mm F1.8"
   ps:City="Exampletown"
   ps:Country="Examplestan"
   Iptc4xmpCore:Location="Harbour"
   cr:Exposure2012="+0.35"
   cr:Contrast2012="+10">
   <tiff:BitsPerSample>
    <rdf:Seq><rdf:li>16</rdf:li><rdf:li>16</rdf:li><rdf:li>16</rdf:li></rdf:Seq>
   </tiff:BitsPerSample>
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Lighthouse &amp; coast</rdf:li></rdf:Alt></dc:title>
   <dc:subject><rdf:Bag><rdf:li>lighthouse</rdf:li><rdf:li>coast</rdf:li></rdf:Bag></dc:subject>
   <xmpMM:History>
    <rdf:Seq>
     <rdf:li stEvt:action="saved" stEvt:when="2024-06-02T09:00:00+02:00"/>
    </rdf:Seq>
   </xmpMM:History>
   <cr:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li></rdf:Seq></cr:ToneCurvePV2012>
   <!-- a comment survives -->
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>

<?xpacket end="w"?>"#;

    fn run(policy: XmpPolicy) -> (String, XmpResult) {
        let r = filter(LR.as_bytes(), &policy);
        let s = String::from_utf8(r.packet.clone().expect("packet written")).unwrap();
        (s, r)
    }

    #[test]
    fn defaults_remove_location_serials_history_and_storage() {
        let (s, r) = run(DEFAULTS);
        assert!(s.starts_with(PACKET_HEADER) && s.ends_with(PACKET_TRAILER));
        assert_eq!(s.matches("xpacket").count(), 2);
        for gone in [
            "ImageWidth",
            "PixelXDimension",
            "BitsPerSample",
            "GPSLatitude",
            "GPSLongitude",
            "SerialNumber",
            "ps:City",
            "ps:Country",
            "Iptc4xmpCore:Location=",
            "Exposure2012",
            "ToneCurvePV2012",
            "xmpMM:History",
            "stEvt:action",
        ] {
            assert!(!s.contains(gone), "{gone} should be removed:\n{s}");
        }
        for kept in [
            "xmp:Rating=\"4\"",
            "tiff:Make=\"Fictional\"",
            "exif:ExposureTime",
            "aux:Lens=",
            "Lighthouse &amp; coast",
            "<rdf:li>coast</rdf:li>",
            "<!-- a comment survives -->",
        ] {
            assert!(s.contains(kept), "{kept} should be kept:\n{s}");
        }
        assert!(s.contains("tiff:Orientation=\"1\""));
        assert!(r.found.gps && r.found.location_names && r.found.serials && r.found.history);
        assert!(
            r.removed.gps && r.removed.location_names && r.removed.serials && r.removed.history
        );
        assert!(!r.removed.camera && !r.gps_written);
        assert!(r.warnings.is_empty());
        // Attribute lines disappear completely; no blank lines remain.
        assert!(!s.contains("\n\n"), "{s}");
    }

    #[test]
    fn everything_on_keeps_all_but_storage() {
        let (s, r) = run(ALL_ON);
        for kept in [
            "GPSLatitude",
            "SerialNumber",
            "ps:City",
            "Exposure2012",
            "xmpMM:History",
            "ToneCurvePV2012",
        ] {
            assert!(s.contains(kept), "{kept}");
        }
        assert!(!s.contains("ImageWidth") && !s.contains("BitsPerSample"));
        assert!(r.gps_written);
        assert_eq!(r.removed, Categories::default());
    }

    #[test]
    fn exif_off_removes_camera_mirrors_everywhere() {
        let (s, r) = run(XmpPolicy {
            exif: false,
            ..ALL_ON
        });
        for gone in [
            "tiff:Make",
            "tiff:Model",
            "exif:Exposure",
            "exif:GPS",
            "aux:",
        ] {
            assert!(!s.replace("xmlns:aux=", "").contains(gone), "{gone}:\n{s}");
        }
        assert!(
            !s.contains("ExposureTime") && !s.contains("GPSLatitude") && !s.contains("aux:Lens")
        );
        assert!(s.contains("ps:City") && s.contains("xmp:Rating"));
        assert!(r.removed.camera && r.removed.gps && !r.gps_written);
    }

    #[test]
    fn converted_to_srgb_and_dpi() {
        let x = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmlns:xmpNote="http://ns.adobe.com/xmp/note/"
 photoshop:ICCProfile="ProPhoto RGB" xmpNote:HasExtendedXMP="ABCDEF">
<exif:ColorSpace>65535</exif:ColorSpace>
<tiff:XResolution>300/1</tiff:XResolution>
<tiff:Orientation>8</tiff:Orientation>
</rdf:Description></rdf:RDF></x:xmpmeta>"#;
        let p = XmpPolicy {
            converted_to_srgb: true,
            dpi: false,
            ..ALL_ON
        };
        let s = String::from_utf8(filter(x.as_bytes(), &p).packet.unwrap()).unwrap();
        assert!(
            !s.contains("ICCProfile")
                && !s.contains("HasExtendedXMP")
                && !s.contains("XResolution")
        );
        assert!(s.contains("<exif:ColorSpace>1</exif:ColorSpace>"));
        assert!(s.contains("<tiff:Orientation>1</tiff:Orientation>"));
        let s = String::from_utf8(filter(x.as_bytes(), &ALL_ON).packet.unwrap()).unwrap();
        assert!(s.contains("ICCProfile") && s.contains("65535") && s.contains("XResolution"));
        assert!(!s.contains("HasExtendedXMP"));
    }

    #[test]
    fn namespaces_resolved_by_uri_not_prefix() {
        // "exif" prefix bound to a foreign namespace must be left alone, and
        // a property in the real exif namespace under prefix "e" is found.
        let x = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="urn:example:not-exif" xmlns:e="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="keep" e:GPSLatitude="1,2N"><e:GPSLongitude>3,4E</e:GPSLongitude><exif:GPSLongitude>keep</exif:GPSLongitude></rdf:Description></rdf:RDF>"#;
        let r = filter(x.as_bytes(), &DEFAULTS);
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        assert!(s.contains(r#"exif:GPSLatitude="keep""#) && s.contains("<exif:GPSLongitude>keep"));
        assert!(!s.contains("e:GPSLatitude") && !s.contains("<e:GPSLongitude>"));
        assert!(r.found.gps && r.removed.gps);
    }

    #[test]
    fn default_namespace_elements() {
        let x = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description><SerialNumber xmlns="http://ns.adobe.com/exif/1.0/aux/">X</SerialNumber><Rating xmlns="http://ns.adobe.com/xap/1.0/">3</Rating></rdf:Description></rdf:RDF>"#;
        let s = String::from_utf8(filter(x.as_bytes(), &DEFAULTS).packet.unwrap()).unwrap();
        assert!(!s.contains("SerialNumber") && s.contains("Rating"));
    }

    #[test]
    fn nested_fields_are_not_top_level_properties() {
        // A struct field named like a removable property is only removed
        // with its top-level parent.
        let x = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:a="urn:example:a/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"><a:Struct rdf:parseType="Resource"><photoshop:City>Kept</photoshop:City></a:Struct></rdf:Description></rdf:RDF>"#;
        let s = String::from_utf8(filter(x.as_bytes(), &DEFAULTS).packet.unwrap()).unwrap();
        assert!(s.contains("Kept"));
    }

    #[test]
    fn malformed_is_dropped_with_warning() {
        for bad in [
            &b"<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'><rdf:Description>"[..],
            b"<x:xmpmeta xmlns:x='adobe:ns:meta/'></x:xmpmeta>",
            b"<a><b></a></b>",
            b"<rdf:RDF><undeclared:x/></rdf:RDF>",
            b"\xff\xfe<\0",
            b"<!DOCTYPE x [<!ENTITY a 'b'>]><rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'/>",
            b"",
        ] {
            let r = filter(bad, &DEFAULTS);
            assert!(r.packet.is_none(), "{:?}", String::from_utf8_lossy(bad));
            assert_eq!(r.warnings.len(), 1);
        }
    }

    #[test]
    fn trailing_nul_and_bom_are_tolerated() {
        let mut x = "\u{FEFF}".as_bytes().to_vec();
        x.extend(b"<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"/>\0\0");
        let r = filter(&x, &DEFAULTS);
        assert!(r.packet.is_some(), "{:?}", r.warnings);
    }

    fn big_packet(history_bytes: usize, other_bytes: usize) -> String {
        format!(
            r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" crs:Big="{}"><dc:description>{}</dc:description></rdf:Description></rdf:RDF>"#,
            "h".repeat(history_bytes),
            "d".repeat(other_bytes)
        )
    }

    #[test]
    fn oversized_drops_history_then_everything() {
        let x = big_packet(70_000, 100);
        let r = filter(x.as_bytes(), &ALL_ON);
        let p = r.packet.expect("history dropped, rest fits");
        assert!(p.len() <= MAX_XMP_PACKET);
        assert!(!String::from_utf8(p).unwrap().contains("crs:Big"));
        assert!(r.removed.history);
        assert_eq!(r.warnings, ["XMP larger than 64 KB: edit history dropped"]);

        let x = big_packet(10, 70_000);
        let r = filter(x.as_bytes(), &ALL_ON);
        assert!(r.packet.is_none());
        assert_eq!(r.warnings.len(), 2);
        let r = filter(x.as_bytes(), &DEFAULTS);
        assert!(r.packet.is_none());
        assert_eq!(r.warnings.len(), 1);
    }

    #[test]
    fn attribute_scanner() {
        let tag = br#"<rdf:Description a="1" b = '2"x' c="">"#;
        let attrs = scan_attributes(tag, 0).unwrap();
        assert_eq!(attrs.len(), 3);
        assert_eq!(&tag[attrs[1].value.0..attrs[1].value.1], b"2\"x");
        assert_eq!(&tag[attrs[1].full.0..attrs[1].full.1], b" b = '2\"x'");
        assert!(scan_attributes(b"<a b=\"1\"c=\"2\">", 0).is_none());
        assert!(scan_attributes(b"<a b=1>", 0).is_none());
        assert_eq!(scan_attributes(b"<a/>", 0).unwrap().len(), 0);
    }

    proptest! {
        #[test]
        fn never_panics_on_arbitrary_input(s in ".{0,300}", bytes in prop::collection::vec(any::<u8>(), 0..300)) {
            let _ = filter(s.as_bytes(), &DEFAULTS);
            let _ = filter(&bytes, &ALL_ON);
        }

        #[test]
        fn never_panics_on_mutated_packets(cuts in prop::collection::vec((0usize..LR.len(), 0usize..8, "[<>/=\"' a-z:]{0,3}"), 0..6)) {
            let mut s = LR.to_string();
            for (pos, del, ins) in cuts {
                let mut pos = pos.min(s.len());
                while !s.is_char_boundary(pos) { pos -= 1; }
                let mut end = (pos + del).min(s.len());
                while !s.is_char_boundary(end) { end -= 1; }
                s.replace_range(pos..end, &ins);
            }
            let r = filter(s.as_bytes(), &DEFAULTS);
            if let Some(p) = r.packet {
                prop_assert!(p.len() <= MAX_XMP_PACKET);
                let text = String::from_utf8(p).unwrap();
                prop_assert!(check_well_formed(&text).is_ok());
            }
        }
    }

    #[test]
    fn embedded_xmp_thumbnails_are_always_removed() {
        let packet = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpGImg="http://ns.adobe.com/xap/1.0/g/img/" xmp:Rating="4">
<xmp:Thumbnails><rdf:Alt><rdf:li rdf:parseType="Resource"><xmpGImg:format>JPEG</xmpGImg:format><xmpGImg:image>/9j/4AAQSkZJRgABAQ</xmpGImg:image></rdf:li></rdf:Alt></xmp:Thumbnails>
</rdf:Description></rdf:RDF></x:xmpmeta>"#;
        let r = filter(packet.as_bytes(), &ALL_ON);
        let out = String::from_utf8(r.packet.expect("packet kept")).unwrap();
        assert!(
            !out.contains("Thumbnails") && !out.contains("/9j/"),
            "{out}"
        );
        assert!(out.contains("Rating"), "{out}");
    }
}
