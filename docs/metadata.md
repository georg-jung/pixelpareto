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
   1 (Exif IFD0 and `tiff:Orientation` in XMP), and the Exif/XMP pixel
   dimensions are the output's.
4. Location, serial numbers and edit history are separate switches and are
   removed from **every** container they appear in (EXIF, XMP, IPTC).
5. Odd source metadata never fails a conversion. Damaged parts are dropped
   and listed in `MetadataReport.warnings`.
6. The report is truthful: `written` only lists what is in the file,
   `removed` only what the source had and was deliberately left out.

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
ASCII values get a terminating NUL if they lack one.

| Directory | Written |
|-----------|---------|
| IFD0 | ImageDescription, Make, Model, Software, DateTime, Artist, Copyright (copied); Orientation = 1; X/YResolution + ResolutionUnit (only with `dpi`); YCbCrPositioning = 1 (centered, true for our JPEGs). Everything else is dropped. |
| Exif IFD | All entries except MakerNote (0x927C), CompressedBitsPerPixel, OffsetSchema, Padding and pointers. PixelX/YDimension rewritten as LONG with the output size. ExifVersion "0232" added if missing. |
| Interop IFD | Copied when the Exif IFD is written. |
| GPS IFD | Copied only with `location`. |
| IFD1 / thumbnail | Never written. Embedded previews (EXIF IFD1, Photoshop resources, `xmp:Thumbnails`) are dropped: they would be stale or redundant, and every current viewer (browsers, Google Photos, Finder, Explorer) builds its own preview from the image. A re-encoded thumbnail would cost 5–20 KB per file for no benefit. |

- **Maker notes are always dropped** (reported as "Maker notes"). They are
  vendor-private structures whose internal offsets are relative to the
  original file; moving them silently corrupts them for every reader that
  understands them. A small Exif block without them is preferable to a
  large one that lies.
- `serial_numbers = false` drops BodySerialNumber (0xA431) and
  LensSerialNumber (0xA435). (The DNG CameraSerialNumber in IFD0 is never
  copied anyway.)
- `OutputFacts.converted_to_srgb` sets ColorSpace = 1 and
  InteroperabilityIndex = "R98" (when an Interop IFD exists), so a
  converted file does not claim Adobe RGB ("R03") or "uncalibrated".
- Capture time (DateTimeOriginal, SubSecTime*, OffsetTime*) is copied as is.
  `report.capture_time` is built from what was written, e.g.
  `2024:06:01 18:22:05.31 +02:00` (falls back to DateTimeDigitized).
- No Exif block is written when the source has nothing photographic (only
  storage tags, orientation and resolution). Then, and when `exif = false`,
  the print resolution goes into a JFIF APP0 segment instead.
- Size: the block must fit one APP1 segment (65 527 bytes of TIFF). If it
  does not, the largest optional entries (e.g. UserComment) are dropped one
  by one, each with a warning; dates, camera, lens, dimensions and
  orientation are never dropped.

## XMP (`xmp.rs`)

The packet is tokenized with quick-xml. Properties are recognized by
namespace URI and local name — never by prefix — both as attributes of a
top-level `rdf:Description` and as its child elements. Removals and
changes are applied as edits to the original text, so everything kept is
byte-identical (formatting, comments, unknown namespaces, nested
structures). The result is re-parsed as a check, then wrapped in a fresh
`<?xpacket begin="\u{FEFF}" id="W5M0MpCehiHzreSzNTczkc9d"?>` …
`<?xpacket end="w"?>` envelope without padding.

| Condition | Removed |
|-----------|---------|
| always | `tiff:ImageWidth/ImageLength/BitsPerSample/Compression/PhotometricInterpretation/SamplesPerPixel/PlanarConfiguration/YCbCrSubSampling`, `exif:PixelXDimension/PixelYDimension`, `xmpNote:HasExtendedXMP` (Extended XMP is never written) |
| always | `tiff:Orientation` is set to 1 |
| `location = false` | `exif:GPS*`; `photoshop:City/State/Country`, `Iptc4xmpCore:Location/CountryCode`, `Iptc4xmpExt:LocationCreated/LocationShown` |
| `serial_numbers = false` | `aux:SerialNumber/LensSerialNumber`, `exifEX:BodySerialNumber/LensSerialNumber` |
| `edit_history = false` | all `crs:*` and `crss:*`, `xmpMM:History/DerivedFrom/Ingredients/Pantry`, `photoshop:DocumentAncestors` |
| `exif = false` | `tiff:Make/Model`, all `exif:*`, `exifEX:*`, `aux:*` ("camera data off" means off in XMP too) |
| `dpi = false` | `tiff:XResolution/YResolution/ResolutionUnit` |
| converted to sRGB | `photoshop:ICCProfile` removed, `exif:ColorSpace` set to 1 |
| `xmp = false` | the whole packet |

Size: the packet must be ≤ 65 502 bytes (one APP1 segment). If it is
larger, edit history is dropped even when enabled (warning); if it is still
too large, XMP is not written (warning). Malformed XML, undeclared prefixes,
a DOCTYPE, non-UTF-8 data or a missing `rdf:RDF` drop the XMP with a
warning.

Rationale for removing XMP storage properties: Lightroom writes the TIFF's
dimensions and bit depth into XMP as well; leaving them would contradict
the JPEG.

## IPTC-IIM (`iptc.rs`)

Written when `iptc = true` and the source has IIM data. The dataset
structure is validated (0x1C markers, lengths; extended-length datasets are
rejected; trailing zero padding of TIFF tag 33723 is ignored); damaged data
is dropped with a warning. With `location = false`, datasets 2:26 (location
code), 2:27 (location name), 2:90 (City), 2:92 (Sublocation), 2:95
(Province/State), 2:100 (Country code) and 2:101 (Country name) are
removed. Records containing only envelope/version datasets are not written.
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

`written`: "EXIF", "Print resolution", "XMP", "IPTC", "GPS location".
`removed`: "EXIF", "XMP", "IPTC" (switch off), "Print resolution",
"Maker notes", "Serial numbers", "Location names", "Edit history",
"GPS location". `source_had_location` is true when the GPS IFD or XMP has
latitude and longitude; `location_written` when the output has them.

## Testing

- Unit tests per file (both byte orders, type re-encoding, malformed and
  looping structures, size limits) and proptest fuzzing of the TIFF parser,
  the IPTC parser and the XMP filter.
- Exif output is validated with kamadak-exif, an independent parser.
- `tests/metadata_exiftool.rs` converts the fixtures in
  `tests/fixtures/metadata/` (made by `scripts/make-metadata-fixtures.sh`
  with exiftool; fictional values) into real JPEGs and checks them with
  exiftool, including `exiftool -validate`. It is skipped without exiftool
  unless `PIXELPARETO_REQUIRE_EXIFTOOL=1`.

## Known limitations

- Only the first image's IFD0 is read; SubIFDs (e.g. DNG raw data) are
  ignored by design.
- XMP must be UTF-8. Properties are only recognized at the top level of
  `rdf:Description` elements directly under `rdf:RDF` (the XMP serialization
  rule); typed top-level nodes are left untouched. `rdf:Description`
  elements that become empty and now-unused namespace declarations are
  left in place (valid RDF, a few bytes).
- XMP that is too large is dropped rather than shortened property by
  property (beyond edit history).
- `exif = false` does not remove `xmp:CreateDate` or
  `photoshop:DateCreated`: these are descriptive dates also used by
  IPTC/XMP workflows, not camera data.
- Resolution with ResolutionUnit "none" is not written anywhere.
- Maker notes are never preserved (see above); camera-specific details that
  only exist there (e.g. some lens names) are lost.
- IIM extended-length datasets are not supported (the whole IPTC block is
  dropped with a warning).
