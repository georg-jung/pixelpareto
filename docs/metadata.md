# Metadata carry-over

How PixelPareto moves metadata from a TIFF (or PNG) into the JPEG it writes.
Code: `crates/pixelpareto-core/src/metadata/`. Switches:
`MetadataSettings` in `crates/pixelpareto-core/src/settings.rs`.

## Policy

1. Metadata about the **photograph** is carried over: capture time, camera,
   lens, exposure, authorship, copyright, title, keywords, rating.
2. Metadata about the **source file's storage** is never copied: strip/tile
   layout, compression, bit depth, sample format, planar configuration,
   dimensions, sub-IFDs, thumbnails. The JPEG's own values are written
   instead, because copied storage tags describe a file that no longer
   exists and confuse readers (a 16-bit `BitsPerSample` or a TIFF
   `ImageWidth` in a JPEG's Exif is simply wrong).
3. Pixels are always delivered upright. Orientation is therefore written as
   1 in Exif IFD0 and in any surviving XMP `tiff:Orientation`. Exif pixel
   dimensions describe the output. XMP dimensions are removed. Orientations
   5–8 exchange X and Y print resolution in Exif, JFIF and XMP.
4. Location, serial numbers and edit history are separate switches and are
   removed from **every** container they appear in (EXIF, XMP, IPTC).
   People (names and face areas) is a switch too; only XMP has such
   fields.
   Creator and copyright are a cross-container switch too (see below), so
   a photographer can deliver the copyright without the capture data.
5. Odd source metadata never fails a conversion. Damaged parts are dropped
   and listed in `MetadataReport.warnings`.
6. The report is truthful: `written` only lists what is in the file,
   `removed` only what the source had and was deliberately left out.

## Creator and copyright

`copyright` is a category across containers, like `location`, but it
works in both directions (settings JSON without the field, e.g. from
before it existed, means on): when on, these fields are written even when
their container's switch (`exif`, `xmp`, `iptc`) is off; when off, they are
removed from every container even when its switch is on. All other fields
follow their container switches as before.

| Container | Fields |
|-----------|--------|
| EXIF IFD0 | Artist (0x013B), Copyright (0x8298) |
| XMP | `dc:creator`, `dc:rights`, all of `xmpRights:*` (`http://ns.adobe.com/xap/1.0/rights/`: Marked, Owner, UsageTerms, WebStatement, Certificate), all of `plus:*` (PLUS licensing, `http://ns.useplus.org/ldf/xmp/1.0/`: copyright owner, image creator, licensor, releases), all of `cc:*` (Creative Commons, `http://creativecommons.org/ns#`: license, attribution name and URL, ...), `Iptc4xmpCore:CreatorContactInfo`, `photoshop:Credit`, `photoshop:Source`, `photoshop:AuthorsPosition`, `tiff:Artist`, `tiff:Copyright` (the Exif mirrors), `exifEX:Photographer`, `xmpDM:artist`, `xmpDM:copyright` |
| IPTC-IIM | 2:80 By-line, 2:85 By-line Title, 2:110 Credit, 2:115 Source, 2:116 Copyright Notice, 2:118 Contact (like `CreatorContactInfo`) |

- PLUS and Creative Commons hold the copyright owner, image creator,
  licensor and license; with the switch off a creator's name must not
  survive in them. `exifEX:Photographer` is creator data, not camera data:
  it stays with `exif = false` and `copyright = true`.
- With `exif = false` and `copyright = true`, an Exif block with only
  Artist/Copyright is written, plus what every block gets (Orientation 1,
  YCbCrPositioning, Exif IFD with versions, ComponentsConfiguration,
  ColorSpace and dimensions, rebuilt Interop index). The print resolution
  then lives in IFD0 like in every Exif block (`dpi` decides), not in JFIF.
  No camera, capture, GPS, ImageDescription, Software or DateTime.
- With `xmp = false` and `copyright = true`, the packet keeps only the
  copyright properties (with their structure, `x:xmpmeta`, `rdf:RDF`,
  node elements and `rdf:about`), or is not written when the source has
  none. Elements outside `rdf:RDF` (other than the root and `x:xmpmeta`)
  are removed. XML comments of the source packet are not properties and
  survive in such a copyright-only packet, like in every filtered packet.
- With `iptc = false` and `copyright = true`, only 1:90 (CodedCharacterSet),
  2:00 (record version) and the copyright datasets are written, or nothing.
- XMP: the switch acts on **top-level properties** (children and property
  attributes of node elements directly inside `rdf:RDF`). Everything inside
  a property follows it: a `dc:rights` nested in another structure (for
  example the rights of a depicted artwork) is not the photo's copyright
  and follows `xmp`. Inside copyright properties the serial-number name
  rule does not apply, so `plus:CopyrightOwnerName` is not mistaken for a
  camera owner; location rules still apply everywhere.
- Report: "Copyright" in `written` when any of these fields was written;
  in `removed` when the source had some and `copyright` is off. "EXIF",
  "XMP" and "IPTC" refer to the rest: each is in `written` only when
  something other than creator, copyright, print resolution and generated
  structure was written to that container, and in `removed` only when its
  switch is off and the source had such other content (unparsable XMP or
  IPTC counts). A container holding only creator and copyright is reported
  as "Copyright" alone. An XMP packet with no property left is not written.

## Reading (`tiff_structure.rs`)

A small bounded parser reads IFD0 of the first image, the Exif IFD
(0x8769), the GPS IFD (0x8825) and the Interoperability IFD (0xA005 inside
Exif), plus the blobs XMP (tag 700), IPTC-IIM (33723), Photoshop image
resources (34377; IPTC is taken from resource 0x0404 when 33723 is absent)
and ICC (34675). Classic TIFF and BigTIFF, both byte orders. Pixel data is
never touched. Entry values are kept in source byte order with type and
count.

Limits: at most 4096 entries per directory, 16 MiB per value, 64 MiB of
values in total, 16 directories. A damaged header or IFD0 directory is
`Error::Malformed`; callers should treat that as "no metadata". Damaged
entries (offset out of range, size overflow, unknown type), damaged or
looping sub-IFDs and damaged IRBs only drop that part and add a warning
(warnings are only raised for parts that would have been used). The parser
is fuzzed with proptest (arbitrary bytes, mutated and truncated TIFFs).

`SourceMetadata::from_exif_block` reads a bare Exif TIFF structure (PNG
`eXIf`, JPEG APP1 payload, with or without the `Exif\0\0` prefix).

## EXIF (`exif_writer.rs`)

A fresh little-endian TIFF structure is built; multi-byte values are
re-encoded from the source byte order. Only field types 1–12 are copied.
ASCII values get a terminating NUL if they lack one. For UserComment,
GPSProcessingMethod and GPSAreaInformation with a `UNICODE\0` header, the
writer converts the UCS-2 payload to little-endian. A byte order mark
overrides the TIFF byte order and is omitted from the output.

| Directory | Written |
|-----------|---------|
| IFD0 | ImageDescription, Make, Model, Software, DateTime (copied, with `exif`), Artist, Copyright (copied, with `copyright`); Orientation = 1; X/YResolution + ResolutionUnit (the source values with `dpi`, else Exif's default 72 dpi, since Exif 2.32 makes them mandatory); YCbCrPositioning = 1 (centered, true for our JPEGs; not written for grayscale). Everything else is dropped. |
| Exif IFD | Allowlisted photographic fields with compatible types and counts. No baseline TIFF tags, DNG tags, private extensions, MakerNote, CompressedBitsPerPixel or Gamma (the written profile defines the transfer curve). Every Exif block gets an Exif IFD with ExifVersion (default "0232"), FlashpixVersion (default "0100"), rebuilt ComponentsConfiguration, ColorSpace and upright PixelX/YDimension as LONG. |
| Interop IFD | Rebuilt InteroperabilityIndex (0x0001) where applicable, version (0x0002) and related image fields (0x1000–0x1002) only. |
| GPS IFD | Only standard entries 0x0000–0x001F with compatible field types, and only with `location`. |
| IFD1 / thumbnail | Never written. Embedded previews (EXIF IFD1, Photoshop resources, `xmp:Thumbnails`) are dropped: they would be stale or redundant, and every current viewer (browsers, Google Photos, Finder, Explorer) builds its own preview from the image. A re-encoded thumbnail would cost 5–20 KB per file for no benefit. |

- **Maker notes are always dropped** (reported as "Maker notes"). They are
  vendor-private structures whose internal offsets are relative to the
  original file; moving them silently corrupts them for every reader that
  understands them. A small Exif block without them is preferable to a
  large one that lies.
- `serial_numbers = false` removes BodySerialNumber (0xA431),
  LensSerialNumber (0xA435), CameraOwnerName (0xA430) and ImageUniqueID
  (0xA420): they identify a camera, a person or a specific file. No other
  directory accepts those tags. DNG CameraSerialNumber (0xC62F) is excluded
  from all directories.
- `OutputFacts.color_space` determines ColorSpace and InteroperabilityIndex.
  sRGB, including untagged output treated as sRGB and gray with the sRGB
  curve, gets 1 and "R98". Adobe RGB gets 65535 (uncalibrated) and "R03".
  All other spaces get 65535 and no index. The embedded ICC profile defines
  the actual color space.
- Capture time (DateTimeOriginal, SubSecTime*, OffsetTime*) is copied as is.
  `report.capture_time` is built from what was written, e.g.
  `2024:06:01 18:22:05.31 +02:00` (falls back to DateTimeDigitized).
- No Exif block is written when the source has nothing photographic (only
  storage tags, orientation and resolution), or nothing the switches keep.
  Then the print resolution goes into a JFIF APP0 segment instead.
- One APP1 segment holds at most 65 527 bytes of Exif TIFF data.
  ImageDescription, Artist, Copyright and UserComment are limited to
  4096 bytes each, including any ASCII terminator. The same limit bounds
  protected camera, lens and capture-time strings. The writer accounts
  for directory pointers and padding, then drops the largest optional
  values first until the block fits. Each truncation or removal produces
  a warning. Required fields, print resolution, camera make and model,
  lens model, both capture dates and all their subsecond and offset fields
  are protected.

## XMP (`xmp.rs`)

The filter uses quick-xml to resolve namespace URIs after XML unescaping.
It checks elements and attributes at every depth, including typed nodes,
structured properties and RDF list items. Edits preserve the original bytes
of untouched properties, formatting and comments. The output has a fresh
`<?xpacket begin="\u{FEFF}" id="W5M0MpCehiHzreSzNTczkc9d"?>` …
`<?xpacket end="w"?>` envelope without padding.

| Condition | Action |
|-----------|--------|
| Always | Remove TIFF dimensions, bit depth, compression, photometric interpretation, samples per pixel, sample format, planar configuration, strip and tile layout, YCbCr positioning, subsampling and coefficients, TransferFunction, WhitePoint, PrimaryChromaticities and ReferenceBlackWhite. Remove Exif PixelX/YDimension, ComponentsConfiguration and CompressedBitsPerPixel. |
| Always | Remove `xmp:Thumbnails`, `xmpNote:HasExtendedXMP` and `xmpMM:Pantry`. Pantry can contain metadata from other documents. |
| Always | Set existing `tiff:Orientation` to 1, `exif:ColorSpace` to the Exif value and `dc:format` to `image/jpeg` (Lightroom writes `image/tiff`). Remove `photoshop:ICCProfile`. |
| Always | Remove `tiff:NativeDigest`, `exif:NativeDigest` and `photoshop:LegacyIPTCDigest`: digests of the source's fields, which no longer match what is written. |
| `location = false` (also) | `xmpDM:shotLocation`. |
| `location = false` | Remove properties containing GPS, Latitude, Longitude or Altitude in any namespace, ignoring ASCII case. Remove `photoshop:City/State/Country`, `Iptc4xmpCore:Location/CountryCode`, `Iptc4xmpExt:LocationCreated/LocationShown`, `dc:coverage` (a place or coordinates), and any property whose name contains "Location" in any namespace (vendor fields such as `MicrosoftPhoto:LocationName`), except Exif's `SubjectLocation` (a pixel position). |
| `serial_numbers = false` | Remove any property whose name contains SerialNumber, OwnerName or ImageUniqueID in any namespace (ignoring ASCII case), plus `aux:ImageNumber`. |
| `edit_history = false` (also) | `xmpMM:DocumentID`, `InstanceID`, `OriginalDocumentID`, `PreservedFileName` (identifiers and the original file name linking the JPEG to the source's history). |
| `edit_history = false` | Remove all `crs:*` and `crss:*` (Lightroom, Camera Raw), all `darktable:*` (`http://darktable.sf.net/`: darktable's develop history, masks and module order, written by default into its TIFF exports), `xmpMM:History/DerivedFrom/Ingredients` and `photoshop:DocumentAncestors`. |
| `people = false` | Remove `Iptc4xmpExt:PersonInImage`, `PersonInImageWDetails` and `ImageRegion` (IPTC Extension persons and image regions), all of `mwg-rs:*` (`http://www.metadataworkinggroup.com/schemas/regions/`: `mwg-rs:Regions`, the face regions with names written by Lightroom, digiKam and others; also pet, focus and barcode regions), all of `acdsee-rs:*` (`http://ns.acdsee.com/regions/`: ACDSee's face regions) and `MP:RegionInfo` (`http://ns.microsoft.com/photo/1.2/`: Windows Photo Gallery people tags). |
| `exif = false` | Remove `tiff:Make/Model`, all `exif:*`, `exifEX:*`, `aux:*`, GPS and serial properties. |
| `dpi = false` | Remove `tiff:XResolution/YResolution/ResolutionUnit`. |
| `copyright = false` | Remove the creator and copyright properties (see above). |
| `xmp = false` | Remove every other property; omit the packet unless a copyright property remains. |
| Always | Omit a packet in which no property remains. |

The packet must fit in one APP1 segment (65 502 bytes). If it is larger
and edit history was kept (`xmp` and `edit_history` on, history present),
the filter retries without edit history (all other switches as before)
and warns. If it is still too large, XMP is omitted with a warning. The
final packet must parse through EOF with a single root, an `rdf:RDF` element, bound prefixes, unique
expanded attribute names and valid XML references. Malformed packets,
DOCTYPE declarations and non-UTF-8 data cause a warning and no XMP output.

## IPTC-IIM (`iptc.rs`)

When `iptc` or `copyright` is on, the filter validates the 0x1C markers
and lengths, ignoring trailing zero padding from TIFF tag 33723. It
rejects damaged data and extended-length datasets with a warning. Only the
following datasets can survive, in their original order.

| Record | Datasets |
|--------|----------|
| 1 | 90 (CodedCharacterSet) |
| 2 | 0 (record version) |
| 2, only with `iptc` | 5, 15, 20, 25, 40, 55, 60, 62, 63, 103, 105, 120, 122 |
| 2, only with `iptc` and `location` | 90, 92, 95, 100, 101 |
| 2, only with `copyright` | 80, 85, 110, 115, 116, 118 |

IPTC-IIM has no person or region dataset (people in IIM are only named in
keywords or captions), so `people` does not act on IPTC.

Object preview format, version and data (2:200–202) are always discarded
because the embedded image can contain its own GPS and other private data.
The report lists "IPTC preview" when the filter drops these datasets.
Envelope and version markers alone do not produce an IPTC segment.
Output: APP13 `Photoshop 3.0\0` + one `8BIM` resource 0x0404 (empty name,
even-padded). No IPTC digest (0x0425) is written, so readers do not flag a
mismatch with XMP.

## JPEG segments (`jpeg_segments.rs`)

Inserted right after SOI, in this order:

1. APP0 JFIF 1.02 — only when no Exif block is written; density from the
   source resolution (`dpi`), else aspect ratio 1:1.
2. APP1 Exif (`Exif\0\0` + TIFF).
3. APP1 XMP (`http://ns.adobe.com/xap/1.0/\0` + packet).
4. APP2 ICC (`ICC_PROFILE\0`, 1-based sequence number, chunk count; at most
   65 519 profile bytes per chunk; more than 255 chunks is an error). The
   profile is passed in by the pipeline, which also adds the ICC label to
   the report.
5. APP13 IPTC.

The encoder emits no APPn segments. If the input nevertheless starts with
an APP0 segment it is kept first and no second JFIF segment is added; other
existing APPn segments are left in place after ours.

## Report labels

`written`: "EXIF", "Print resolution", "XMP", "IPTC", "Copyright",
"GPS location".
`removed`: "EXIF", "XMP", "IPTC" (switch off), "Print resolution",
"Maker notes", "Serial numbers", "Location names", "Edit history", "People tags",
"IPTC preview",
"Copyright", "GPS location". `source_had_location` is true when the GPS IFD or XMP has
both latitude and longitude. The output needs a pair in the written GPS IFD
or the validated XMP packet for `location_written` to be true. A reference
direction or altitude alone does not count.

## Testing

- Unit tests per file (both byte orders, type re-encoding, malformed and
  looping structures, size limits) and proptest fuzzing of the TIFF parser,
  the IPTC parser and the XMP filter.
- Exif output is validated with kamadak-exif, an independent parser.
- `tests/metadata_exiftool.rs` converts the fixtures in
  `tests/fixtures/metadata/` (made by `scripts/make-metadata-fixtures.sh`
  with exiftool; fictional values) into real JPEGs and checks them with
  exiftool, including `exiftool -validate`. A copy of `lr-le.tif` with
  every creator and rights field (added by exiftool in the test) checks
  the Minimal combination (ICC + copyright: nothing else is written) and
  `copyright = false` (removed from all containers). A copy of `bare-le.tif`
  with a darktable-style XMP packet (written with `-XMP<=`) checks that
  darktable's develop history follows the edit-history switch, also when it
  is too large for one APP1 segment. A copy with every kind of people
  field (`mwg-rs`, `acdsee-rs`, `MP` regions, IPTC Extension persons and
  regions; matched by ExifTool group and value, since tag names differ
  between ExifTool releases) checks the `people`
  switch in both directions. They are skipped without exiftool
  unless `PIXELPARETO_REQUIRE_EXIFTOOL=1`.

## Known limitations

- Only the first image's IFD0 is read; SubIFDs (e.g. DNG raw data) are
  ignored by design.
- XMP must be UTF-8. Empty structures and unused namespace declarations
  may remain after filtering. Privacy switches act on structured field
  names. Captions, keywords, comments and other free text can still contain
  personal information, and so can vendor properties under names we do not
  recognize: "GPS removed" in the report means the fields above, not a
  guarantee that no place is mentioned anywhere.
- XMP that is too large is dropped rather than shortened property by
  property (beyond edit history).
- `people` acts on the person and region properties above. Editors that
  also write people's names as keywords (Lightroom person keywords in
  `dc:subject`, `lr:hierarchicalSubject` and IPTC 2:25, digiKam's
  `People/…` tags) leave them in the keywords, which follow `xmp` and
  `iptc`: they cannot reliably be told apart from other keywords. Remove them in
  the editor if needed.
- `exif = false` does not remove `xmp:CreateDate` or
  `photoshop:DateCreated`: these are descriptive dates also used by
  IPTC/XMP workflows, not camera data.
- Resolution with ResolutionUnit "none" is not written anywhere.
- Maker notes are never preserved (see above); camera-specific details that
  only exist there (e.g. some lens names) are lost.
- IIM extended-length datasets are not supported (the whole IPTC block is
  dropped with a warning).
