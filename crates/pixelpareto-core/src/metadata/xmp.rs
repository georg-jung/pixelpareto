//! Namespace-aware XMP filter.
//!
//! The packet is tokenized with quick-xml; properties are identified by
//! namespace *URI* and local name (never by prefix), whether they are
//! written as attributes or elements at any depth. Edits are applied to the
//! original text, so everything that is kept stays byte-for-byte as it was
//! (formatting, comments, ordering, unknown namespaces).
//!
//! The result is wrapped in a fresh, unpadded `<?xpacket?>` envelope and is
//! guaranteed to fit one JPEG APP1 segment; Extended XMP is never produced.

use std::collections::HashSet;

use super::OutputColorSpace;
use quick_xml::escape::unescape;
use quick_xml::events::{BytesStart, Event};
use quick_xml::name::{Namespace, NamespaceResolver, QName, ResolveResult};
use quick_xml::{Reader, XmlVersion};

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
    /// darktable's develop history (`darktable:history`, `history_end`, masks, ...).
    pub const DARKTABLE: &[u8] = b"http://darktable.sf.net/";
    pub const XMP: &[u8] = b"http://ns.adobe.com/xap/1.0/";
    pub const XMP_MM: &[u8] = b"http://ns.adobe.com/xap/1.0/mm/";
    pub const XMP_DM: &[u8] = b"http://ns.adobe.com/xmp/1.0/DynamicMedia/";
    pub const XMP_NOTE: &[u8] = b"http://ns.adobe.com/xmp/note/";
    pub const PHOTOSHOP: &[u8] = b"http://ns.adobe.com/photoshop/1.0/";
    pub const IPTC_CORE: &[u8] = b"http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/";
    pub const IPTC_EXT: &[u8] = b"http://iptc.org/std/Iptc4xmpExt/2008-02-29/";
    pub const DC: &[u8] = b"http://purl.org/dc/elements/1.1/";
    pub const XMP_RIGHTS: &[u8] = b"http://ns.adobe.com/xap/1.0/rights/";
    /// PLUS licensing (IPTC Extension: copyright owner, image creator, licensor).
    pub const PLUS: &[u8] = b"http://ns.useplus.org/ldf/xmp/1.0/";
    /// Creative Commons rights expression (`cc:license`, `cc:attributionName`, ...).
    pub const CC: &[u8] = b"http://creativecommons.org/ns#";
    /// Metadata Working Group regions (`mwg-rs:Regions`: faces, pets, focus).
    pub const MWG_RS: &[u8] = b"http://www.metadataworkinggroup.com/schemas/regions/";
    /// Microsoft Photo 1.2 (`MP:RegionInfo`: people tags of Windows Photo Gallery).
    pub const MS_PHOTO_1_2: &[u8] = b"http://ns.microsoft.com/photo/1.2/";
    /// ACDSee regions (`acdsee-rs:Regions`: named face regions).
    pub const ACDSEE_RS: &[u8] = b"http://ns.acdsee.com/regions/";
    pub const XMP_META: &[u8] = b"adobe:ns:meta/";
    pub const XML: &[u8] = b"http://www.w3.org/XML/1998/namespace";
}

/// Which properties to keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct XmpPolicy {
    /// The `xmp` switch: properties other than creator and copyright. When
    /// off, the packet keeps only creator and copyright properties (with
    /// `copyright`), or is not written.
    pub xmp: bool,
    /// Creator and copyright properties (`dc:creator`, `dc:rights`,
    /// `xmpRights:*`, `plus:*`, `cc:*`, `Iptc4xmpCore:CreatorContactInfo`,
    /// `photoshop:Credit/Source/AuthorsPosition`, `tiff:Artist/Copyright`,
    /// `exifEX:Photographer`, `xmpDM:artist/copyright`), whatever `xmp` says.
    pub copyright: bool,
    /// Camera/capture mirrors (`tiff:Make/Model`, `exif:*`, `exifEX:*`, `aux:*`).
    pub exif: bool,
    /// GPS coordinates and textual location.
    pub location: bool,
    pub serial_numbers: bool,
    /// `crs:*`, `crss:*`, `darktable:*`, `xmpMM:History/DerivedFrom/Ingredients`,
    /// `photoshop:DocumentAncestors`.
    pub edit_history: bool,
    /// `tiff:XResolution/YResolution/ResolutionUnit`.
    pub dpi: bool,
    /// Names of people shown and image regions (`Iptc4xmpExt:PersonInImage`,
    /// `PersonInImageWDetails`, `ImageRegion`, `mwg-rs:*`, `acdsee-rs:*`,
    /// `MP:RegionInfo`).
    pub people: bool,
    pub color_space: OutputColorSpace,
    pub axes_swapped: bool,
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
    /// Names of people shown and image regions.
    pub people: bool,
    /// Camera/capture mirrors.
    pub camera: bool,
    /// Creator and copyright properties.
    pub copyright: bool,
    /// Any other property (what the `xmp` switch decides).
    pub other: bool,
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
    /// The written packet contains a creator or copyright property.
    pub copyright_written: bool,
    /// The written packet contains another property.
    pub other_written: bool,
    /// The source packet could be parsed (`found` is valid).
    pub parsed: bool,
    pub warnings: Vec<String>,
}

/// Classification of one property.
#[derive(Debug, Clone, Copy, Default)]
struct Class {
    storage: bool,
    gps: bool,
    latitude: bool,
    longitude: bool,
    location_name: bool,
    serial: bool,
    history: bool,
    people: bool,
    camera: bool,
    resolution: bool,
    swapped_name: Option<&'static str>,
    extended_pointer: bool,
    orientation: bool,
    color_space: bool,
    format: bool,
    /// Creator or copyright, when it is a top-level property.
    copyright: bool,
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
            b"YCbCrPositioning",
            b"YCbCrCoefficients",
            b"StripOffsets",
            b"RowsPerStrip",
            b"StripByteCounts",
            b"TransferFunction",
            b"WhitePoint",
            b"PrimaryChromaticities",
            b"ReferenceBlackWhite",
            b"SampleFormat",
            b"TileWidth",
            b"TileLength",
            b"TileOffsets",
            b"TileByteCounts",
        ],
    ) || is(ns::EXIF, &[b"PixelXDimension", b"PixelYDimension", b"ComponentsConfiguration", b"CompressedBitsPerPixel"])
        // Digests of the source's TIFF/Exif/IPTC fields: they no longer
        // match what is written, and readers compare them.
        || is(ns::TIFF, &[b"NativeDigest"])
        || is(ns::EXIF, &[b"NativeDigest"])
        || is(ns::PHOTOSHOP, &[b"ICCProfile", b"LegacyIPTCDigest"])
        || is(ns::XMP_MM, &[b"Pantry"])
        // Embedded preview JPEGs (base64): stale after conversion and
        // redundant; viewers build their own previews from the image.
        || is(ns::XMP, &[b"Thumbnails"]);
    // Camera vendors use their own namespaces, prefixes and capitalization.
    let contains = |name: &[u8]| {
        local
            .windows(name.len())
            .any(|w| w.eq_ignore_ascii_case(name))
    };
    let ends = |name: &[u8]| {
        local
            .get(local.len().saturating_sub(name.len())..)
            .is_some_and(|s| s.eq_ignore_ascii_case(name))
    };
    c.latitude = ends(b"Latitude");
    c.longitude = ends(b"Longitude");
    c.gps = contains(b"gps")
        || contains(b"Latitude")
        || contains(b"Longitude")
        || contains(b"Altitude");
    // Textual location. Beyond the standard fields, any property whose name
    // mentions a location (vendor namespaces such as MicrosoftPhoto) and
    // `dc:coverage`, which may hold a place or coordinates. Exif's
    // SubjectLocation is a pixel position, not a place.
    c.location_name = is(ns::PHOTOSHOP, &[b"City", b"State", b"Country"])
        || is(ns::XMP_DM, &[b"shotLocation"])
        || is(ns::IPTC_CORE, &[b"Location", b"CountryCode"])
        || is(ns::IPTC_EXT, &[b"LocationCreated", b"LocationShown"])
        || is(ns::DC, &[b"coverage"])
        || (contains(b"Location") && !ends(b"SubjectLocation"));
    // Identifiers of a camera, its owner or the file (mirrors the EXIF rule).
    c.serial = contains(b"SerialNumber")
        || contains(b"OwnerName")
        || contains(b"ImageUniqueID")
        || is(ns::AUX, &[b"ImageNumber"]);
    c.history = is(
        ns::XMP_MM,
        &[
            b"DocumentID",
            b"InstanceID",
            b"OriginalDocumentID",
            b"PreservedFileName",
        ],
    ) || ns == ns::CRS
        || ns == ns::CRSS
        || ns == ns::DARKTABLE
        || is(
            ns::XMP_MM,
            &[b"History", b"DerivedFrom", b"Ingredients", b"Pantry"],
        )
        || is(ns::PHOTOSHOP, &[b"DocumentAncestors"]);
    // Who is in the picture, and where: face and other image regions.
    c.people = is(
        ns::IPTC_EXT,
        &[b"PersonInImage", b"PersonInImageWDetails", b"ImageRegion"],
    ) || ns == ns::MWG_RS
        || ns == ns::ACDSEE_RS
        || is(ns::MS_PHOTO_1_2, &[b"RegionInfo"]);
    c.camera =
        is(ns::TIFF, &[b"Make", b"Model"]) || ns == ns::EXIF || ns == ns::EXIF_EX || ns == ns::AUX;
    c.resolution = is(
        ns::TIFF,
        &[b"XResolution", b"YResolution", b"ResolutionUnit"],
    );
    c.swapped_name = match (ns, local) {
        (ns::TIFF, b"XResolution") => Some("YResolution"),
        (ns::TIFF, b"YResolution") => Some("XResolution"),
        _ => None,
    };
    c.extended_pointer = is(ns::XMP_NOTE, &[b"HasExtendedXMP"]);
    c.orientation = is(ns::TIFF, &[b"Orientation"]);
    c.color_space = is(ns::EXIF, &[b"ColorSpace"]);
    c.format = is(ns::DC, &[b"format"]);
    c.copyright = is(ns::DC, &[b"creator", b"rights"])
        || is(ns::TIFF, &[b"Artist", b"Copyright"])
        || is(ns::EXIF_EX, &[b"Photographer"])
        || is(ns::XMP_DM, &[b"artist", b"copyright"])
        || ns == ns::XMP_RIGHTS
        || ns == ns::PLUS
        || ns == ns::CC
        || is(ns::IPTC_CORE, &[b"CreatorContactInfo"])
        || is(ns::PHOTOSHOP, &[b"Credit", b"Source", b"AuthorsPosition"]);
    c
}

/// Where an element sits in the RDF tree. Only top-level properties (and
/// everything inside them) are subject to the `xmp` and `copyright`
/// switches; a property's subtree shares its decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scope {
    /// Outside `rdf:RDF`: the root element and `x:xmpmeta`.
    Outer,
    /// Any other element outside `rdf:RDF`. Not an RDF property, but
    /// removed like one with `xmp = false`; an `rdf:RDF` inside it is still
    /// recognized, so its properties are classified as usual.
    Junk,
    /// `rdf:RDF`.
    Rdf,
    /// A node element directly inside `rdf:RDF` (`rdf:Description` or a
    /// typed node).
    Node,
    /// A property of a node, or anything inside one.
    Property { copyright: bool },
}

impl Scope {
    fn child(parent: Option<Scope>, ns: &[u8], local: &[u8], c: &Class) -> Scope {
        match parent {
            None | Some(Scope::Outer | Scope::Junk) if ns == ns::RDF && local == b"RDF" => {
                Scope::Rdf
            }
            None => Scope::Outer,
            Some(Scope::Outer) if ns == ns::XMP_META => Scope::Outer,
            Some(Scope::Outer | Scope::Junk) => Scope::Junk,
            Some(Scope::Rdf) => Scope::Node,
            Some(Scope::Node) => Scope::Property {
                copyright: c.copyright,
            },
            Some(p @ Scope::Property { .. }) => p,
        }
    }

    /// `Some(copyright)` when the item belongs to a property; `None` for
    /// RDF structure.
    fn property(self) -> Option<bool> {
        match self {
            Scope::Property { copyright } => Some(copyright),
            Scope::Junk => Some(false),
            _ => None,
        }
    }

    /// Scope of an attribute of an element in this scope.
    fn attribute(self, ns: &[u8], c: &Class) -> Option<bool> {
        match self {
            // rdf:about, rdf:ID, xml:lang ... are structure; the rest are
            // properties in attribute form.
            Scope::Node if ns == ns::RDF || ns == ns::XML => None,
            Scope::Node => Some(c.copyright),
            other => other.property(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Keep,
    Remove,
    Set(&'static str),
    Rename(&'static str),
}

/// Bookkeeping of one filter pass.
#[derive(Default)]
struct Stats {
    found: Categories,
    removed: Categories,
    latitude: bool,
    longitude: bool,
    /// A creator or copyright property survives.
    kept_copyright: bool,
    /// Another property survives.
    kept_other: bool,
}

impl Stats {
    /// `property` is `Some(copyright)` for (parts of) properties, `None` for
    /// RDF structure (see [`Scope`]).
    fn decide(&mut self, c: Class, p: &XmpPolicy, hidden: bool, property: Option<bool>) -> Action {
        let copyright = property == Some(true);
        let switched_off = match property {
            Some(true) => !p.copyright,
            Some(false) => !p.xmp,
            None => false,
        };
        // The name rule for camera owners must not catch rights holders
        // (`plus:CopyrightOwnerName`), and `exifEX:Photographer` is no
        // camera data: creator and copyright properties follow the
        // copyright switch alone.
        let c = Class {
            serial: c.serial && !copyright,
            camera: c.camera && !copyright,
            ..c
        };
        let f = &mut self.found;
        f.copyright |= copyright;
        f.other |= property == Some(false);
        self.latitude |= c.latitude;
        self.longitude |= c.longitude;
        f.gps = self.latitude && self.longitude;
        f.location_names |= c.location_name;
        f.serials |= c.serial;
        f.history |= c.history;
        f.people |= c.people;
        f.camera |= c.camera;

        if hidden
            || switched_off
            || c.storage
            || c.extended_pointer
            || (c.gps && (!p.location || !p.exif))
            || (c.location_name && !p.location)
            || (c.serial && (!p.serial_numbers || !p.exif))
            || (c.history && !p.edit_history)
            || (c.people && !p.people)
            || (c.camera && !p.exif)
            || (c.resolution && !p.dpi)
        {
            let r = &mut self.removed;
            // Only what a switch removed: also parts of a subtree that is
            // dropped anyway (e.g. `xmpMM:Pantry`) count only when off.
            r.location_names |= c.location_name && !p.location;
            r.serials |= c.serial && (!p.serial_numbers || !p.exif);
            r.history |= c.history && !p.edit_history;
            r.people |= c.people && !p.people;
            r.camera |= c.camera && !p.exif;
            r.copyright |= copyright && !hidden && !p.copyright;
            return Action::Remove;
        }
        self.kept_copyright |= copyright;
        self.kept_other |= property == Some(false);
        if c.orientation {
            Action::Set("1")
        } else if c.format {
            // The source's MIME type (Lightroom writes image/tiff).
            Action::Set("image/jpeg")
        } else if c.color_space {
            Action::Set(if p.color_space == OutputColorSpace::Srgb {
                "1"
            } else {
                "65535"
            })
        } else if p.axes_swapped
            && let Some(name) = c.swapped_name
        {
            Action::Rename(name)
        } else {
            Action::Keep
        }
    }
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

/// Bind normalized xmlns values once per declaration. NsReader otherwise
/// compares the raw, escaped spelling of each namespace URI.
fn push_namespaces(resolver: &mut NamespaceResolver, e: &BytesStart) -> Result<(), String> {
    resolver.set_level(resolver.level().checked_add(1).ok_or("too deeply nested")?);
    for a in e.attributes().with_checks(false) {
        let a = a.map_err(|e| e.to_string())?;
        if let Some(prefix) = a.key.as_namespace_binding() {
            let uri = a
                .normalized_value(XmlVersion::Implicit1_0)
                .map_err(|e| e.to_string())?;
            resolver
                .add(prefix, Namespace(&uri))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn namespace(r: ResolveResult<'_>) -> Result<&[u8], String> {
    match r {
        ResolveResult::Bound(n) => Ok(n.into_inner().as_bytes()),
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
    let mut reader = Reader::from_str(text);
    let mut resolver = NamespaceResolver::default();
    let mut stats = Stats::default();
    // Keep scanning suppressed subtrees for the source report, but only
    // edit the outermost removed property or replaced scalar.
    let mut suppressed = None;
    let mut scopes: Vec<Scope> = Vec::new();
    let mut saw_rdf = false;
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut edit = |from, to, replacement: &str| -> Result<(), String> {
        out.push_str(text.get(cursor..from).ok_or("invalid edit range")?);
        out.push_str(replacement);
        cursor = to;
        Ok(())
    };

    loop {
        let start = usize::try_from(reader.buffer_position()).map_err(|e| e.to_string())?;
        let event = reader.read_event().map_err(|e| format!("XML error: {e}"))?;
        let end = usize::try_from(reader.buffer_position()).map_err(|e| e.to_string())?;
        let depth = resolver.level();
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                push_namespaces(&mut resolver, e)?;
                let empty = matches!(event, Event::Empty(_));
                if bytes.get(start) != Some(&b'<') || end > bytes.len() {
                    return Err("unexpected tokenizer position".into());
                }
                let (res, local) = resolver.resolve_element(e.name());
                let ns = namespace(res)?;
                let local = local.into_inner();
                saw_rdf |= ns == ns::RDF && local == "RDF";
                let class = classify(ns, local.as_bytes());
                let scope = Scope::child(scopes.last().copied(), ns, local.as_bytes(), &class);
                let action = stats.decide(class, policy, suppressed.is_some(), scope.property());
                if let Action::Rename(name) = action {
                    let to = start + 1 + e.name().0.len();
                    edit(to - local.len(), to, name)?;
                }
                let attrs =
                    scan_attributes(&bytes[start..end], start).ok_or("unparsable attributes")?;
                for a in attrs {
                    let name = QName(text.get(a.name.0..a.name.1).ok_or("bad attribute")?);
                    if name.as_namespace_binding().is_some() {
                        continue;
                    }
                    let (res, local) = resolver.resolve_attribute(name);
                    let attr_ns = namespace(res)?;
                    let local = local.into_inner();
                    let hidden = action == Action::Remove;
                    let class = classify(attr_ns, local.as_bytes());
                    let attr =
                        stats.decide(class, policy, hidden, scope.attribute(attr_ns, &class));
                    if hidden {
                        continue;
                    }
                    match attr {
                        Action::Remove => edit(a.full.0, a.full.1, "")?,
                        Action::Set(value) => edit(a.value.0, a.value.1, value)?,
                        Action::Rename(name) => edit(a.name.1 - local.len(), a.name.1, name)?,
                        Action::Keep => {}
                    }
                }
                if suppressed.is_none() {
                    match action {
                        Action::Remove => {
                            let from = whitespace_before(bytes, start);
                            if empty {
                                edit(from, end, "")?;
                            } else {
                                suppressed = Some((depth, from, action));
                            }
                        }
                        Action::Set(value) if empty => {
                            edit(end - 2, end, &format!(">{value}</{}>", e.name().0))?;
                        }
                        Action::Set(_) => suppressed = Some((depth, end, action)),
                        _ => {}
                    }
                }
                if empty {
                    resolver.pop();
                } else {
                    scopes.push(scope);
                }
            }
            Event::End(e) => {
                let depth = depth.checked_sub(1).ok_or("unbalanced end tag")?;
                scopes.pop();
                if let Some((at, from, action)) = suppressed {
                    if depth == at {
                        if let Action::Set(value) = action {
                            edit(from, start, value)?;
                        } else {
                            edit(from, end, "")?;
                        }
                        suppressed = None;
                    }
                } else if policy.axes_swapped {
                    let (res, local) = resolver.resolve_element(e.name());
                    let local = local.into_inner();
                    if let Some(name) = classify(namespace(res)?, local.as_bytes()).swapped_name {
                        let to = start + 2 + e.name().0.len();
                        edit(to - local.len(), to, name)?;
                    }
                }
                resolver.pop();
            }
            Event::PI(_) | Event::Decl(_) if depth == 0 => edit(start, end, "")?,
            Event::DocType(_) => return Err("DOCTYPE is not allowed in XMP".into()),
            Event::Eof => break,
            _ => {}
        }
    }
    if resolver.level() != 0 || !saw_rdf {
        return Err("incomplete XMP or missing rdf:RDF".into());
    }
    out.push_str(text.get(cursor..).ok_or("invalid edit range")?);
    Ok((out.trim().to_string(), stats))
}

/// Validate the final packet independently of editing decisions and count
/// coordinate properties that actually survived.
fn check_well_formed(text: &str) -> Result<bool, String> {
    let mut reader = Reader::from_str(text);
    let mut resolver = NamespaceResolver::default();
    reader.config_mut().check_comments = true;
    let mut root = false;
    let mut rdf = false;
    let (mut latitude, mut longitude) = (false, false);
    let mut observe = |c: Class| {
        latitude |= c.latitude;
        longitude |= c.longitude;
    };
    loop {
        let event = reader.read_event().map_err(|e| e.to_string())?;
        let depth = resolver.level();
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                push_namespaces(&mut resolver, e)?;
                if depth == 0 {
                    if root {
                        return Err("multiple root elements".into());
                    }
                    root = true;
                }
                let (res, local) = resolver.resolve_element(e.name());
                let ns = namespace(res)?;
                let local = local.into_inner();
                rdf |= ns == ns::RDF && local == "RDF";
                observe(classify(ns, local.as_bytes()));
                let mut names = HashSet::new();
                for a in e.attributes() {
                    let a = a.map_err(|e| e.to_string())?;
                    if a.value.contains('<') {
                        return Err("unescaped '<' in attribute".into());
                    }
                    unescape(&a.value).map_err(|e| e.to_string())?;
                    if a.key.as_namespace_binding().is_some() {
                        continue;
                    }
                    let (res, local) = resolver.resolve_attribute(a.key);
                    let ns = namespace(res)?;
                    let local = local.into_inner();
                    observe(classify(ns, local.as_bytes()));
                    if !names.insert((ns, local)) {
                        return Err("duplicate expanded attribute".into());
                    }
                }
                if matches!(event, Event::Empty(_)) {
                    resolver.pop();
                }
            }
            Event::End(_) => resolver.pop(),
            Event::Text(t) if depth == 0 && !t.trim().is_empty() => {
                return Err("text outside root".into());
            }
            Event::CData(_) | Event::GeneralRef(_) if depth == 0 => {
                return Err("content outside root".into());
            }
            Event::GeneralRef(r) => {
                unescape(&format!("&{};", r.as_ref())).map_err(|e| e.to_string())?;
            }
            Event::DocType(_) | Event::Decl(_) => return Err("unexpected declaration".into()),
            Event::Eof => break,
            _ => {}
        }
    }
    if resolver.level() != 0 || !rdf {
        return Err("incomplete filtered XMP".into());
    }
    Ok(latitude && longitude)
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
    result.parsed = true;
    let (mut body, mut stats) = (body, stats);
    // Only creator and copyright could have survived, and there are none.
    if !policy.xmp && !stats.kept_copyright {
        return result;
    }
    const OVERHEAD: usize = PACKET_HEADER.len() + PACKET_TRAILER.len();
    if body.len() + OVERHEAD > MAX_XMP_PACKET
        && policy.xmp
        && policy.edit_history
        && stats.found.history
    {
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
    // What the switches removed holds even when no packet is written.
    result.removed = stats.removed;
    if body.len() + OVERHEAD > MAX_XMP_PACKET {
        result.warnings.push(format!(
            "XMP is {} KB even after filtering; a JPEG holds at most 64 KB: XMP not written",
            (body.len() + OVERHEAD) / 1024
        ));
        return result;
    }
    let packet = format!("{PACKET_HEADER}{body}{PACKET_TRAILER}");
    match check_well_formed(&packet) {
        Ok(gps) => result.gps_written = gps,
        Err(problem) => {
            result
                .warnings
                .push(format!("XMP is malformed ({problem}); XMP not written"));
            return result;
        }
    }
    // No property survives: no packet, as with IPTC markers alone.
    if !stats.kept_other && !stats.kept_copyright {
        return result;
    }
    result.removed.gps = result.found.gps && !result.gps_written;
    result.copyright_written = stats.kept_copyright;
    result.other_written = stats.kept_other;
    result.packet = Some(packet.into_bytes());
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const ALL_ON: XmpPolicy = XmpPolicy {
        xmp: true,
        copyright: true,
        exif: true,
        location: true,
        serial_numbers: true,
        edit_history: true,
        dpi: true,
        people: true,
        color_space: OutputColorSpace::Other,
        axes_swapped: false,
    };
    const DEFAULTS: XmpPolicy = XmpPolicy {
        location: false,
        serial_numbers: false,
        edit_history: false,
        people: false,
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
            color_space: OutputColorSpace::Srgb,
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
        assert!(!s.contains("ICCProfile") && s.contains("65535") && s.contains("XResolution"));
        assert!(!s.contains("HasExtendedXMP"));
    }

    #[test]
    fn namespaces_resolved_by_uri_not_prefix() {
        // "exif" prefix bound to a foreign namespace must be left alone, and
        // a property in the real exif namespace under prefix "e" is found.
        let x = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="urn:example:not-exif" xmlns:e="http://ns.adobe.com/exif/1.0&#47;" exif:ExposureTime="keep" e:ExposureTime="gone" e:GPSLatitude="1,2N"><e:GPSLongitude>3,4E</e:GPSLongitude><exif:ExposureTime>keep</exif:ExposureTime></rdf:Description></rdf:RDF>"#;
        let r = filter(
            x.as_bytes(),
            &XmpPolicy {
                exif: false,
                ..ALL_ON
            },
        );
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        assert!(!s.contains("gone"));
        assert!(s.contains(r#"exif:ExposureTime="keep""#) && s.contains("<exif:ExposureTime>keep"));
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
    fn nested_location_is_removed() {
        let x = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:a="urn:example:a/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"><a:Struct rdf:parseType="Resource"><photoshop:City>Kept</photoshop:City></a:Struct></rdf:Description></rdf:RDF>"#;
        let s = String::from_utf8(filter(x.as_bytes(), &DEFAULTS).packet.unwrap()).unwrap();
        assert!(!s.contains("Kept"));
    }

    #[test]
    fn nested_fields_and_opaque_pantry_are_filtered_independently() {
        let packet = br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description xmlns:v="urn:vendor" xmlns:mm="http://ns.adobe.com/xap/1.0/mm/"
 xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0&#47;"
 xmlns:t="http://ns.adobe.com/tiff/1.0/">
 <mm:Pantry><rdf:Bag><rdf:li v:GpsLongitude="123" v:CameraSerialNumber="private"/></rdf:Bag></mm:Pantry>
 <v:Struct><rdf:Description v:Latitude="12" v:RelativeAltitude="3" crs:Secret="a" t:Make="x">
  <rdf:Bag><rdf:li v:MygPsTime="b" v:bodySERIALnumber="c"><v:AbsoluteAltitude>5</v:AbsoluteAltitude></rdf:li></rdf:Bag>
  <mm:History>history</mm:History><v:FlightYawDegree>7</v:FlightYawDegree>
 </rdf:Description></v:Struct>
</rdf:Description></rdf:RDF>"#;
        let r = filter(packet, &ALL_ON);
        assert!(r.found.gps && !r.gps_written && r.removed.gps);
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        assert!(!s.contains("Pantry") && !s.contains("private") && !s.contains("Longitude"));
        assert!(s.contains("Latitude") && s.contains("mm:History"));
        let r = filter(
            packet,
            &XmpPolicy {
                exif: false,
                ..DEFAULTS
            },
        );
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        assert!(s.contains("FlightYawDegree"));
        for gone in [
            "Pantry",
            "Latitude",
            "Longitude",
            "Altitude",
            "MygPsTime",
            "bodySERIALnumber",
            "crs:Secret",
            "t:Make",
            "mm:History",
        ] {
            assert!(!s.contains(gone), "{gone}: {s}");
        }
    }

    #[test]
    fn sample_layout_and_profile_fields_are_always_dropped() {
        for name in [
            "t:YCbCrPositioning",
            "t:YCbCrSubSampling",
            "t:YCbCrCoefficients",
            "t:StripOffsets",
            "t:RowsPerStrip",
            "t:StripByteCounts",
            "t:TransferFunction",
            "t:WhitePoint",
            "t:PrimaryChromaticities",
            "t:ReferenceBlackWhite",
            "e:ComponentsConfiguration",
            "e:CompressedBitsPerPixel",
        ] {
            let packet = format!(
                r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
 xmlns:t="http://ns.adobe.com/tiff/1.0/" xmlns:e="http://ns.adobe.com/exif/1.0/">
 <rdf:Description {name}="old"><{name}>old</{name}></rdf:Description></rdf:RDF>"#
            );
            // Nothing else is in the packet, so none is written.
            let r = filter(packet.as_bytes(), &ALL_ON);
            assert!(r.packet.is_none() && r.warnings.is_empty(), "{name}");
            let with_title = packet.replace(
                "</rdf:Description>",
                r#"<dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">t</dc:title></rdf:Description>"#,
            );
            let r = filter(with_title.as_bytes(), &ALL_ON);
            let out = String::from_utf8(r.packet.unwrap()).unwrap();
            assert!(!out.contains("old") && out.contains("dc:title"), "{name}");
        }
    }

    #[test]
    fn malformed_is_dropped_with_warning() {
        for bad in [
            &b"<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'><rdf:Description>"[..],
            b"<x:xmpmeta xmlns:x='adobe:ns:meta/'></x:xmpmeta>",
            b"<a><b></a></b>",
            br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/"><exif:UserComment missing:foo="hello"/></rdf:Description></rdf:RDF>"#,
            br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><a xmlns:x="urn:t/" xmlns:y="urn:t&#47;" x:value="1" y:value="2"/></rdf:RDF>"#,
            br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/><extra/>"#,
            br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">&unknown;</rdf:RDF>"#,
            br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" a="&unknown;"/>"#,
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
        x.extend(b"<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" xmp:Rating=\"3\"/></rdf:RDF>\0\0");
        let r = filter(&x, &DEFAULTS);
        assert!(r.packet.is_some(), "{:?}", r.warnings);
        // An empty packet is valid but not written.
        let r = filter(
            b"<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"/>",
            &DEFAULTS,
        );
        assert!(r.packet.is_none() && r.warnings.is_empty() && r.parsed);
    }

    #[test]
    fn darktable_develop_history_is_edit_history() {
        // The shape darktable writes into exported TIFFs (fictional values).
        let x = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"
 xmlns:darktable="http://darktable.sf.net/" xmp:Rating="3" darktable:history_end="1" darktable:xmp_version="5">
 <darktable:history><rdf:Seq><rdf:li darktable:operation="exposure" darktable:params="0000"/></rdf:Seq></darktable:history>
 <dc:subject><rdf:Bag><rdf:li>lighthouse</rdf:li></rdf:Bag></dc:subject>
</rdf:Description></rdf:RDF></x:xmpmeta>"#;
        let r = filter(x, &DEFAULTS);
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        assert!(!s.contains("darktable:"), "{s}");
        assert!(
            s.contains("xmp:Rating=\"3\"") && s.contains("lighthouse"),
            "{s}"
        );
        assert!(r.found.history && r.removed.history);
        let r = filter(x, &ALL_ON);
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        assert!(s.contains("darktable:history_end") && s.contains("darktable:operation"));
    }

    /// Lightroom-style people tags and face regions, IPTC Extension
    /// persons and regions, Windows Photo Gallery and ACDSee regions
    /// (fictional names).
    /// `{history}` is a Camera Raw attribute of the given size.
    fn people_packet(history_bytes: usize) -> String {
        format!(
            r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"
 xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
 xmlns:ext="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
 xmlns:mwg-rs="http://www.metadataworkinggroup.com/schemas/regions/"
 xmlns:stDim="http://ns.adobe.com/xap/1.0/sType/Dimensions#"
 xmlns:stArea="http://ns.adobe.com/xmp/sType/Area#"
 xmlns:MP="http://ns.microsoft.com/photo/1.2/"
 xmlns:MPRI="http://ns.microsoft.com/photo/1.2/t/RegionInfo#"
 xmlns:MPReg="http://ns.microsoft.com/photo/1.2/t/Region#"
 xmlns:acdsee-rs="http://ns.acdsee.com/regions/" crs:Big="{}">
 <dc:subject><rdf:Bag><rdf:li>lighthouse</rdf:li></rdf:Bag></dc:subject>
 <ext:PersonInImage><rdf:Bag><rdf:li>Erika Muster</rdf:li></rdf:Bag></ext:PersonInImage>
 <ext:PersonInImageWDetails><rdf:Bag><rdf:li ext:PersonName="Erika Muster"/></rdf:Bag></ext:PersonInImageWDetails>
 <mwg-rs:Regions rdf:parseType="Resource">
  <mwg-rs:AppliedToDimensions stDim:w="320" stDim:h="240" stDim:unit="pixel"/>
  <mwg-rs:RegionList><rdf:Bag><rdf:li><rdf:Description mwg-rs:Name="Erika Muster" mwg-rs:Type="Face">
   <mwg-rs:Area stArea:x="0.5" stArea:y="0.4" stArea:w="0.1" stArea:h="0.2" stArea:unit="normalized"/>
  </rdf:Description></rdf:li></rdf:Bag></mwg-rs:RegionList>
 </mwg-rs:Regions>
 <MP:RegionInfo rdf:parseType="Resource"><MPRI:Regions><rdf:Bag><rdf:li MPReg:PersonDisplayName="Erika Muster" MPReg:Rectangle="0.45, 0.3, 0.1, 0.2"/></rdf:Bag></MPRI:Regions></MP:RegionInfo>
 <ext:ImageRegion><rdf:Bag><rdf:li ext:Name="Erika Muster"/></rdf:Bag></ext:ImageRegion>
 <acdsee-rs:Regions rdf:parseType="Resource"><acdsee-rs:RegionList><rdf:Bag><rdf:li acdsee-rs:Name="Erika Muster" acdsee-rs:Type="Face"/></rdf:Bag></acdsee-rs:RegionList></acdsee-rs:Regions>
</rdf:Description></rdf:RDF></x:xmpmeta>"#,
            "h".repeat(history_bytes)
        )
    }

    #[test]
    fn people_and_regions_follow_the_people_switch() {
        let x = people_packet(10);
        let r = filter(x.as_bytes(), &DEFAULTS);
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        for gone in [
            "Erika",
            "PersonInImage",
            "mwg-rs:",
            "MP:RegionInfo",
            "MPReg:",
            "acdsee-rs:",
        ] {
            assert!(!s.contains(gone), "{gone}: {s}");
        }
        assert!(s.contains("lighthouse"), "{s}");
        assert!(r.found.people && r.removed.people);

        let r = filter(x.as_bytes(), &ALL_ON);
        let s = String::from_utf8(r.packet.unwrap()).unwrap();
        assert_eq!(s.matches("Erika Muster").count(), 6, "{s}");
        assert!(s.contains("mwg-rs:Regions") && s.contains("MP:RegionInfo"));
        assert!(r.found.people && !r.removed.people);
        // People inside the always-dropped Pantry are not reported as removed by the switch.
        let pantry = br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:ext="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>t</dc:title><xmpMM:Pantry><rdf:Bag><rdf:li ext:PersonInImage="X"/></rdf:Bag></xmpMM:Pantry></rdf:Description></rdf:RDF>"#;
        assert!(!filter(pantry, &ALL_ON).removed.people);
        assert!(filter(pantry, &DEFAULTS).removed.people);

        // The retry without edit history keeps people off.
        let x = people_packet(70_000);
        let p = XmpPolicy {
            people: false,
            ..ALL_ON
        };
        let r = filter(x.as_bytes(), &p);
        let s = String::from_utf8(r.packet.expect("history dropped, rest fits")).unwrap();
        assert!(!s.contains("Erika") && !s.contains("crs:Big") && s.contains("lighthouse"));
        assert!(r.removed.people && r.removed.history);
        assert_eq!(r.warnings, ["XMP larger than 64 KB: edit history dropped"]);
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

    /// Creator and rights in every form: attributes, elements, structures,
    /// a second node and a typed node, next to other properties.
    const RIGHTS: &str = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Test Toolkit"><junk:Note xmlns:junk="urn:junk">outer secret</junk:Note>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
 <rdf:Description rdf:about=""
   xmlns:dc="http://purl.org/dc/elements/1.1/"
   xmlns:r="http://ns.adobe.com/xap/1.0/rights/"
   xmlns:ps="http://ns.adobe.com/photoshop/1.0/"
   xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/"
   xmlns:plus="http://ns.useplus.org/ldf/xmp/1.0/"
   xmlns:xmp="http://ns.adobe.com/xap/1.0/"
   xmlns:exif="http://ns.adobe.com/exif/1.0/"
   xmlns:v="urn:vendor"
   xmlns:tiff="http://ns.adobe.com/tiff/1.0/"
   xmlns:exifEX="http://cipa.jp/exif/1.0/"
   xmlns:xmpDM="http://ns.adobe.com/xmp/1.0/DynamicMedia/"
   xmlns:cc="http://creativecommons.org/ns#"
  r:Marked="True" ps:Credit="Example Agency" xmp:Rating="4" exif:ExposureTime="1/250"
  tiff:Artist="Tiff Artist" tiff:Copyright="Tiff Copyright" exifEX:Photographer="Exif Photographer"
  xmpDM:artist="DM Artist" xmpDM:copyright="DM Copyright" cc:attributionName="CC Name">
  <dc:creator><rdf:Seq><rdf:li>Erika Example</rdf:li></rdf:Seq></dc:creator>
  <dc:rights><rdf:Alt><rdf:li xml:lang="x-default">(c) 2024 Erika Example</rdf:li></rdf:Alt></dc:rights>
  <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Lighthouse</rdf:li></rdf:Alt></dc:title>
  <Iptc4xmpCore:CreatorContactInfo rdf:parseType="Resource"><Iptc4xmpCore:CiEmailWork>erika@example.com</Iptc4xmpCore:CiEmailWork></Iptc4xmpCore:CreatorContactInfo>
  <plus:CopyrightOwner><rdf:Seq><rdf:li rdf:parseType="Resource"><plus:CopyrightOwnerName>Owner Example</plus:CopyrightOwnerName></rdf:li></rdf:Seq></plus:CopyrightOwner>
  <ps:AuthorsPosition>Photographer</ps:AuthorsPosition>
  <ps:Source>Example Archive</ps:Source>
  <v:Struct rdf:parseType="Resource"><dc:rights>artwork rights</dc:rights><v:Note>vendor note</v:Note></v:Struct>
 </rdf:Description>
 <rdf:Description rdf:about="" xmlns:r="http://ns.adobe.com/xap/1.0/rights/" r:WebStatement="https://example.com/rights"/>
 <v:Photo rdf:about="" xmlns:v="urn:vendor" xmlns:r="http://ns.adobe.com/xap/1.0/rights/" r:Owner="Typed Owner" v:Other="typed other"/>
</rdf:RDF></x:xmpmeta>"#;

    /// Every creator and rights value of [`RIGHTS`].
    const RIGHTS_VALUES: [&str; 16] = [
        "Tiff Artist",
        "Tiff Copyright",
        "Exif Photographer",
        "DM Artist",
        "DM Copyright",
        "CC Name",
        "r:Marked",
        "Example Agency",
        "Erika Example",
        "(c) 2024 Erika Example",
        "erika@example.com",
        "Owner Example",
        "Photographer",
        "Example Archive",
        "https://example.com/rights",
        "Typed Owner",
    ];
    /// Everything else in [`RIGHTS`] that `xmp` decides.
    const OTHER_VALUES: [&str; 6] = [
        "xmp:Rating",
        "1/250",
        "Lighthouse",
        "vendor note",
        "typed other",
        "outer secret",
    ];

    fn rights(xmp: bool, copyright: bool) -> XmpResult {
        filter(
            RIGHTS.as_bytes(),
            &XmpPolicy {
                xmp,
                copyright,
                ..ALL_ON
            },
        )
    }

    #[test]
    fn copyright_on_keeps_creator_and_rights_with_or_without_xmp() {
        for xmp in [true, false] {
            let r = rights(xmp, true);
            assert!(r.warnings.is_empty(), "{:?}", r.warnings);
            let out = String::from_utf8(r.packet.clone().expect("packet")).unwrap();
            for v in RIGHTS_VALUES {
                assert!(out.contains(v), "{v} missing (xmp {xmp}):\n{out}");
            }
            for v in OTHER_VALUES {
                assert_eq!(out.contains(v), xmp, "{v} (xmp {xmp}):\n{out}");
            }
            // Fields of a non-copyright structure follow the structure.
            assert_eq!(out.contains("artwork rights"), xmp, "{out}");
            // Structure stays; the result is a valid packet.
            assert!(
                out.contains("x:xmptk") && out.contains("rdf:about"),
                "{out}"
            );
            assert!(check_well_formed(&out).is_ok());
            assert!(r.found.copyright && r.copyright_written && !r.removed.copyright);
        }
    }

    #[test]
    fn photographer_is_copyright_not_camera_data() {
        let r = filter(
            RIGHTS.as_bytes(),
            &XmpPolicy {
                xmp: false,
                exif: false,
                ..ALL_ON
            },
        );
        let out = String::from_utf8(r.packet.expect("packet")).unwrap();
        assert!(
            out.contains("Exif Photographer") && !out.contains("1/250"),
            "{out}"
        );
        assert!(!r.removed.camera || !out.contains("exif:ExposureTime"));
    }

    #[test]
    fn copyright_off_removes_creator_and_rights_with_or_without_xmp() {
        let r = rights(true, false);
        let out = String::from_utf8(r.packet.clone().expect("packet")).unwrap();
        for v in RIGHTS_VALUES {
            assert!(!out.contains(v), "{v} survived:\n{out}");
        }
        for v in OTHER_VALUES {
            assert!(out.contains(v), "{v} missing:\n{out}");
        }
        assert!(r.found.copyright && r.removed.copyright && !r.copyright_written);

        // Both off: nothing to write, but the source is still described.
        let r = rights(false, false);
        assert!(r.packet.is_none() && r.warnings.is_empty());
        assert!(r.found.copyright);
    }

    /// Found by proptest: a root wrapper in an unknown namespace must not
    /// hide the properties below it from the copyright switch.
    #[test]
    fn unknown_wrappers_do_not_hide_properties() {
        for (from, to) in [
            (r#"xmlns:x="adobe:ns:meta/""#, r#"xmlns:x="dobe:ns:meta/""#),
            ("<rdf:RDF ", "<w:Wrap xmlns:w=\"urn:w\"><rdf:RDF "),
        ] {
            let mut packet = RIGHTS.replacen(from, to, 1);
            if to.contains("w:Wrap") {
                packet = packet.replace("</rdf:RDF>", "</rdf:RDF></w:Wrap>");
            }
            let r = filter(
                packet.as_bytes(),
                &XmpPolicy {
                    copyright: false,
                    ..ALL_ON
                },
            );
            let out = String::from_utf8(r.packet.expect("packet")).unwrap();
            assert!(!out.contains("Erika Example"), "{out}");
            assert!(out.contains("Lighthouse"), "{out}");
        }
    }

    #[test]
    fn copyright_only_packet_needs_a_copyright_property() {
        let policy = XmpPolicy {
            xmp: false,
            ..ALL_ON
        };
        let r = filter(LR.as_bytes(), &policy);
        assert!(r.packet.is_none() && r.warnings.is_empty(), "{r:?}");
        assert!(r.found.gps && !r.found.copyright);
        // Malformed XMP still warns: copyright could have been kept.
        let r = filter(b"<not xml", &policy);
        assert!(r.packet.is_none() && r.warnings.len() == 1);
    }

    proptest! {
        #[test]
        fn never_panics_on_arbitrary_input(s in ".{0,300}", bytes in prop::collection::vec(any::<u8>(), 0..300), xmp: bool, copyright: bool) {
            let _ = filter(s.as_bytes(), &DEFAULTS);
            let _ = filter(&bytes, &ALL_ON);
            let _ = filter(&bytes, &XmpPolicy { xmp, copyright, ..DEFAULTS });
        }

        #[test]
        fn never_panics_on_mutated_rights_packets(cuts in prop::collection::vec((0usize..RIGHTS.len(), 0usize..8, "[<>/=\"' a-z:]{0,3}"), 0..6), xmp: bool, copyright: bool) {
            let mut s = RIGHTS.to_string();
            for (pos, del, ins) in cuts {
                let mut pos = pos.min(s.len());
                while !s.is_char_boundary(pos) { pos -= 1; }
                let mut end = (pos + del).min(s.len());
                while !s.is_char_boundary(end) { end -= 1; }
                s.replace_range(pos..end, &ins);
            }
            let r = filter(s.as_bytes(), &XmpPolicy { xmp, copyright, ..DEFAULTS });
            if let Some(p) = r.packet {
                prop_assert!(p.len() <= MAX_XMP_PACKET);
                prop_assert!(xmp || r.copyright_written);
                let text = String::from_utf8(p).unwrap();
                prop_assert!(check_well_formed(&text).is_ok());
                if !copyright {
                    // No property the filter recognizes as creator or
                    // copyright is left (a mutated namespace URI may turn
                    // `dc:creator` into some other property, so the text
                    // itself can remain).
                    prop_assert!(!r.copyright_written);
                    let again = filter(text.as_bytes(), &XmpPolicy { xmp: false, copyright: true, ..DEFAULTS });
                    prop_assert!(!again.copyright_written);
                }
            }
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

    #[test]
    fn coverage_and_vendor_location_properties_follow_the_location_switch() {
        let packet = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:MicrosoftPhoto="http://ns.microsoft.com/photo/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/"
 dc:coverage="-31.5, 150.25" MicrosoftPhoto:LocationName="Hidden Cove" exif:SubjectLocation="100 200">
 <dc:description><rdf:Alt><rdf:li xml:lang="x-default">A caption</rdf:li></rdf:Alt></dc:description>
</rdf:Description>
</rdf:RDF></x:xmpmeta>"#;
        let r = filter(packet.as_bytes(), &DEFAULTS);
        let out = String::from_utf8(r.packet.clone().expect("kept")).unwrap();
        for gone in ["-31.5, 150.25", "Hidden Cove"] {
            assert!(!out.contains(gone), "{gone} survived: {out}");
        }
        assert!(r.found.location_names && r.removed.location_names);
        // A pixel position is not a place; free text is not rewritten.
        assert!(
            out.contains("100 200") && out.contains("A caption"),
            "{out}"
        );
        let all =
            String::from_utf8(filter(packet.as_bytes(), &ALL_ON).packet.expect("kept")).unwrap();
        assert!(
            all.contains("-31.5, 150.25") && all.contains("Hidden Cove"),
            "{all}"
        );
    }

    #[test]
    fn identifiers_and_shot_location_follow_their_switches() {
        let packet = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmpDM="http://ns.adobe.com/xmp/1.0/DynamicMedia/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:aux="http://ns.adobe.com/exif/1.0/aux/" xmlns:dc="http://purl.org/dc/elements/1.1/"
 xmpDM:shotLocation="Secret Beach" xmpMM:DocumentID="xmp.did:123" xmpMM:InstanceID="xmp.iid:456" aux:OwnerName="Jane Doe" dc:format="image/tiff"
 xmpMM:PreservedFileName="DSC_0001.ARW" xmlns:exifEX="http://cipa.jp/exif/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" exifEX:CameraOwnerName="Erika Owner" exifEX:ImageUniqueID="UID456" exif:ImageUniqueID="UID123"/>
</rdf:RDF></x:xmpmeta>"#;
        let out =
            String::from_utf8(filter(packet.as_bytes(), &DEFAULTS).packet.expect("kept")).unwrap();
        for gone in [
            "Secret Beach",
            "xmp.did:123",
            "xmp.iid:456",
            "Jane Doe",
            "DSC_0001.ARW",
            "Erika Owner",
            "UID456",
            "UID123",
        ] {
            assert!(!out.contains(gone), "{gone} survived: {out}");
        }
        let all =
            String::from_utf8(filter(packet.as_bytes(), &ALL_ON).packet.expect("kept")).unwrap();
        for kept in ["Secret Beach", "xmp.did:123", "Jane Doe"] {
            assert!(
                all.contains(kept),
                "{kept} missing with everything on: {all}"
            );
        }
        for out in [&out, &all] {
            assert!(
                out.contains(r#"dc:format="image/jpeg""#) && !out.contains("image/tiff"),
                "{out}"
            );
        }
    }

    #[test]
    fn source_format_and_digests_are_not_carried_over() {
        let packet = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
 tiff:NativeDigest="256,257;ABC" exif:NativeDigest="36864;DEF" photoshop:LegacyIPTCDigest="0123456789ABCDEF" photoshop:Headline="Kept">
<dc:format>image/tiff</dc:format>
</rdf:Description></rdf:RDF></x:xmpmeta>"#;
        for policy in [&DEFAULTS, &ALL_ON] {
            let out =
                String::from_utf8(filter(packet.as_bytes(), policy).packet.expect("kept")).unwrap();
            for gone in ["NativeDigest", "LegacyIPTCDigest", "image/tiff"] {
                assert!(!out.contains(gone), "{gone} survived: {out}");
            }
            assert!(out.contains("<dc:format>image/jpeg</dc:format>"), "{out}");
            assert!(out.contains("Kept"), "{out}");
        }
    }
}
