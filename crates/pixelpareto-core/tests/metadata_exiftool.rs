//! Cross-implementation check of the metadata module: fixture TIFFs (made
//! with exiftool, see scripts/make-metadata-fixtures.sh) go through
//! `from_tiff` → `prepare` → `inject` into a real zenjpeg JPEG, and the
//! result is read back with exiftool, kamadak-exif and the zenjpeg decoder.
//!
//! Skipped (with a note on stderr) when exiftool is not installed, unless
//! `PIXELPARETO_REQUIRE_EXIFTOOL=1`. `EXIFTOOL` overrides the binary.

use std::path::{Path, PathBuf};
use std::process::Command;

use pixelpareto_core::Settings;
use pixelpareto_core::metadata::{
    self, OutputColorSpace, OutputFacts, PreparedMetadata, SourceMetadata, jpeg_segments,
};
use pixelpareto_core::settings::{ColorHandling, MetadataSettings};
use serde_json::{Map, Value};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/metadata");

fn exiftool() -> Option<String> {
    let bin = std::env::var("EXIFTOOL").unwrap_or_else(|_| "exiftool".into());
    let ok = Command::new(&bin)
        .arg("-ver")
        .output()
        .is_ok_and(|o| o.status.success());
    if ok {
        return Some(bin);
    }
    if std::env::var("PIXELPARETO_REQUIRE_EXIFTOOL").as_deref() == Ok("1") {
        panic!("exiftool is required (PIXELPARETO_REQUIRE_EXIFTOOL=1) but `{bin}` did not run");
    }
    eprintln!("note: exiftool not found; skipping exiftool cross-checks");
    None
}

fn tiny_jpeg(w: u32, h: u32) -> Vec<u8> {
    use zenjpeg::encoder::{ChromaSubsampling, EncoderConfig, PixelLayout, Unstoppable};
    let rgb: Vec<u8> = (0..w * h)
        .flat_map(|i| [(i * 7) as u8, (i * 3) as u8, 128])
        .collect();
    let mut enc = EncoderConfig::ycbcr(90.0, ChromaSubsampling::Quarter)
        .encode_from_bytes(w, h, PixelLayout::Rgb8Srgb)
        .unwrap();
    enc.push_packed(&rgb, Unstoppable).unwrap();
    enc.finish().unwrap()
}

fn scratch_dir() -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("metadata-exiftool");
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct Converted {
    source: SourceMetadata,
    prepared: PreparedMetadata,
    jpeg: Vec<u8>,
    path: PathBuf,
}

fn convert(fixture: &str, settings: &MetadataSettings, tag: &str) -> Converted {
    convert_file(&Path::new(FIXTURES).join(fixture), settings, tag)
}

fn convert_file(input: &Path, settings: &MetadataSettings, tag: &str) -> Converted {
    let fixture = input.file_name().unwrap().to_str().unwrap();
    let tiff = std::fs::read(input).unwrap();
    let source = SourceMetadata::from_tiff(&tiff).unwrap();
    assert!(source.warnings.is_empty(), "{:?}", source.warnings);
    // Upright output dimensions: orientations 5–8 swap width and height.
    let (w, h) = if source.orientation() >= 5 {
        (16, 24)
    } else {
        (24, 16)
    };
    let facts = OutputFacts {
        width: w,
        height: h,
        color_space: if source.icc.is_none() {
            OutputColorSpace::Srgb
        } else if fixture == "lr-be-rot6.tif" {
            OutputColorSpace::AdobeRgb
        } else {
            OutputColorSpace::Other
        },
        axes_swapped: source.orientation() >= 5,
        grayscale: false,
    };
    let prepared = metadata::prepare(&source, settings, &facts);
    let icc = if settings.icc {
        source.icc.as_deref()
    } else {
        None
    };
    let jpeg = metadata::inject(&tiny_jpeg(w, h), &prepared, icc).unwrap();
    let path = scratch_dir().join(format!("{}-{tag}.jpg", fixture.trim_end_matches(".tif")));
    std::fs::write(&path, &jpeg).unwrap();

    // The JPEG still decodes, at the expected size.
    let decoded = zenjpeg::decoder::Decoder::new()
        .decode(&jpeg, zenjpeg::encoder::Unstoppable)
        .expect("JPEG with metadata decodes");
    assert_eq!(decoded.dimensions(), (w, h));
    Converted {
        source,
        prepared,
        jpeg,
        path,
    }
}

fn read_json(exiftool: &str, path: &Path, extra: &[&str]) -> Map<String, Value> {
    let out = Command::new(exiftool)
        .args(["-j", "-G1", "-n", "-a"])
        .args(extra)
        .arg(path)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "exiftool failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    v.as_array().unwrap()[0].as_object().unwrap().clone()
}

/// Value as a string, whether exiftool printed it as a number or a string.
fn s(m: &Map<String, Value>, key: &str) -> String {
    match m.get(key) {
        Some(Value::String(v)) => v.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| v.to_string().trim_matches('"').to_string())
            .collect::<Vec<_>>()
            .join(", "),
        Some(v) => v.to_string(),
        None => panic!("{key} missing; have:\n{}", keys(m)),
    }
}

fn num(m: &Map<String, Value>, key: &str) -> f64 {
    m.get(key)
        .and_then(Value::as_f64)
        .unwrap_or_else(|| panic!("{key} missing or not a number; have:\n{}", keys(m)))
}

fn keys(m: &Map<String, Value>) -> String {
    m.iter()
        .map(|(k, v)| format!("  {k} = {v}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn assert_absent(m: &Map<String, Value>, pred: impl Fn(&str) -> bool, what: &str) {
    let found: Vec<_> = m.keys().filter(|k| pred(k)).collect();
    assert!(found.is_empty(), "{what} should be absent, found {found:?}");
}

fn assert_no_exiftool_problems(exiftool: &str, path: &Path, m: &Map<String, Value>) {
    assert_absent(
        m,
        |k| k == "ExifTool:Warning" || k == "ExifTool:Error",
        "exiftool warnings/errors",
    );
    let v = read_json(exiftool, path, &["-validate", "-warning"]);
    assert_absent(&v, |k| k == "ExifTool:Error", "validation errors");
    // Remaining validation warnings, if any, must be "minor" ones about
    // optional tags, never about structure.
    let warnings: Vec<String> = v
        .iter()
        .filter(|(k, _)| k.starts_with("ExifTool:Warning"))
        .map(|(_, w)| w.to_string())
        .collect();
    for w in &warnings {
        assert!(
            w.contains("[minor]"),
            "validation warning for {}: {w}",
            path.display()
        );
    }
    // With -n, Validate is "<errors> <warnings> <minor warnings>".
    let summary = s(&v, "ExifTool:Validate");
    let counts: Vec<u32> = summary
        .split_whitespace()
        .map(|n| n.parse().unwrap())
        .collect();
    assert_eq!(counts.len(), 3, "{summary}");
    assert_eq!(
        counts[0],
        0,
        "validation errors in {}: {summary}",
        path.display()
    );
    assert_eq!(
        counts[1],
        counts[2],
        "non-minor validation warnings in {}: {warnings:?}",
        path.display()
    );
}

fn assert_capture_and_camera(m: &Map<String, Value>) {
    assert_eq!(s(m, "ExifIFD:DateTimeOriginal"), "2024:06:01 18:22:05");
    assert_eq!(s(m, "ExifIFD:SubSecTimeOriginal"), "31");
    assert_eq!(s(m, "ExifIFD:OffsetTimeOriginal"), "+02:00");
    assert_eq!(s(m, "ExifIFD:CreateDate"), "2024:06:01 18:22:05");
    assert_eq!(s(m, "ExifIFD:SubSecTimeDigitized"), "31");
    assert_eq!(s(m, "ExifIFD:OffsetTimeDigitized"), "+02:00");
    assert_eq!(s(m, "ExifIFD:OffsetTime"), "+02:00");
    assert_eq!(s(m, "IFD0:ModifyDate"), "2024:06:02 09:00:00");
    assert_eq!(s(m, "IFD0:Make"), "Fictional Optics");
    assert_eq!(s(m, "IFD0:Model"), "Fictional Optics FX-1");
    assert_eq!(s(m, "IFD0:Software"), "Fictional Raw Developer 1.0");
    assert_eq!(s(m, "IFD0:ImageDescription"), "Lighthouse at dusk");
    assert_eq!(s(m, "IFD0:Artist"), "Erika Example");
    assert_eq!(s(m, "IFD0:Copyright"), "(c) 2024 Erika Example");
    assert_eq!(s(m, "ExifIFD:LensMake"), "Fictional Optics");
    assert_eq!(s(m, "ExifIFD:LensModel"), "Fictional 35mm F1.8");
    assert_eq!(s(m, "ExifIFD:LensInfo"), "35 35 1.8 1.8");
    assert!((num(m, "ExifIFD:ExposureTime") - 0.004).abs() < 1e-9);
    assert!((num(m, "ExifIFD:FNumber") - 5.6).abs() < 1e-9);
    assert_eq!(num(m, "ExifIFD:ISO"), 400.0);
    assert_eq!(num(m, "ExifIFD:FocalLength"), 35.0);
    assert!((num(m, "ExifIFD:ExposureCompensation") + 1.0 / 3.0).abs() < 1e-3);
    assert_eq!(num(m, "ExifIFD:ExposureProgram"), 1.0);
    assert_eq!(s(m, "ExifIFD:UserComment"), "Fictional test image");
}

fn assert_storage_rebuilt(m: &Map<String, Value>, w: u32, h: u32) {
    assert_eq!(num(m, "IFD0:Orientation"), 1.0);
    assert_eq!(num(m, "ExifIFD:ExifImageWidth"), f64::from(w));
    assert_eq!(num(m, "ExifIFD:ExifImageHeight"), f64::from(h));
    for k in [
        "IFD0:ImageWidth",
        "IFD0:ImageHeight",
        "IFD0:BitsPerSample",
        "IFD0:Compression",
        "IFD0:PhotometricInterpretation",
        "IFD0:StripOffsets",
        "IFD0:StripByteCounts",
        "IFD0:RowsPerStrip",
        "IFD0:SamplesPerPixel",
        "IFD0:PlanarConfiguration",
        "XMP-tiff:ImageWidth",
        "XMP-tiff:ImageHeight",
        "XMP-exif:ExifImageWidth",
        "XMP-exif:ExifImageHeight",
    ] {
        assert!(!m.contains_key(k), "{k} must not be copied from the TIFF");
    }
    assert_absent(m, |k| k.starts_with("IFD1:"), "IFD1 (thumbnail)");
    assert_absent(m, |k| k.contains("MakerNote"), "maker notes");
    if m.contains_key("XMP-tiff:Orientation") {
        assert_eq!(num(m, "XMP-tiff:Orientation"), 1.0);
    }
    // The JPEG's own frame agrees.
    assert_eq!(num(m, "File:ImageWidth"), f64::from(w));
    assert_eq!(num(m, "File:ImageHeight"), f64::from(h));
}

fn assert_descriptive_xmp_and_iptc(m: &Map<String, Value>) {
    assert_eq!(s(m, "XMP-dc:Title"), "Lighthouse at dusk");
    assert_eq!(s(m, "XMP-dc:Subject"), "lighthouse, coast");
    assert_eq!(s(m, "XMP-dc:Rights"), "(c) 2024 Erika Example");
    assert_eq!(s(m, "XMP-dc:Creator"), "Erika Example");
    assert_eq!(num(m, "XMP-xmp:Rating"), 4.0);
    assert_eq!(s(m, "XMP-xmp:CreateDate"), "2024:06:01 18:22:05.31+02:00");
    assert_eq!(s(m, "IPTC:Keywords"), "lighthouse, coast");
    assert_eq!(s(m, "IPTC:By-line"), "Erika Example");
    assert_eq!(s(m, "IPTC:CopyrightNotice"), "(c) 2024 Erika Example");
}

fn assert_icc_identical(c: &Converted) {
    let icc = jpeg_segments::extract_icc(&c.jpeg)
        .unwrap()
        .expect("ICC written");
    assert_eq!(Some(icc), c.source.icc);
}

fn kamadak_check(c: &Converted) {
    let e = exif::Reader::new()
        .read_from_container(&mut std::io::Cursor::new(&c.jpeg))
        .expect("kamadak-exif reads the Exif segment");
    let dto = e
        .get_field(exif::Tag::DateTimeOriginal, exif::In::PRIMARY)
        .unwrap();
    assert_eq!(dto.display_value().to_string(), "2024-06-01 18:22:05");
    let o = e
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .unwrap();
    assert_eq!(o.value.get_uint(0), Some(1));
}

const FULL: [&str; 2] = ["lr-le.tif", "lr-be-rot6.tif"];

#[test]
fn defaults_keep_photo_metadata_and_drop_private_parts() {
    let Some(et) = exiftool() else { return };
    for fixture in FULL {
        let c = convert(fixture, &MetadataSettings::default(), "defaults");
        let m = read_json(&et, &c.path, &[]);
        let (w, h) = if fixture.contains("rot6") {
            (16, 24)
        } else {
            (24, 16)
        };
        assert_capture_and_camera(&m);
        assert_storage_rebuilt(&m, w, h);
        assert_descriptive_xmp_and_iptc(&m);
        assert_eq!(num(&m, "IFD0:XResolution"), 300.0);
        assert_eq!(num(&m, "IFD0:ResolutionUnit"), 2.0);
        assert_absent(
            &m,
            |k| k.starts_with("JFIF:"),
            "JFIF (Exif carries the resolution)",
        );

        // Location off: coordinates and place names gone from every container.
        assert_absent(&m, |k| k.starts_with("GPS:") || k.contains(":GPS"), "GPS");
        for k in [
            "XMP-photoshop:City",
            "XMP-photoshop:State",
            "XMP-photoshop:Country",
            "XMP-iptcCore:Location",
            "XMP-iptcCore:CountryCode",
            "IPTC:City",
            "IPTC:Sub-location",
            "IPTC:Province-State",
            "IPTC:Country-PrimaryLocationCode",
            "IPTC:Country-PrimaryLocationName",
        ] {
            assert!(!m.contains_key(k), "{k} must be removed with location off");
        }
        // Serial numbers off.
        for k in [
            "ExifIFD:SerialNumber",
            "ExifIFD:LensSerialNumber",
            "XMP-aux:SerialNumber",
            "XMP-aux:LensSerialNumber",
        ] {
            assert!(
                !m.contains_key(k),
                "{k} must be removed with serial numbers off"
            );
        }
        assert_eq!(s(&m, "XMP-aux:Lens"), "Fictional 35mm F1.8");
        // Edit history off.
        assert_absent(&m, |k| k.starts_with("XMP-crs:"), "crs develop settings");
        assert_absent(
            &m,
            |k| k.starts_with("XMP-xmpMM:History") || k.starts_with("XMP-xmpMM:DerivedFrom"),
            "xmpMM history",
        );
        // Document identifiers link the JPEG to the source TIFF/RAW history.
        assert!(!m.contains_key("XMP-xmpMM:DocumentID"));
        assert!(!m.contains_key("XMP-xmpMM:InstanceID"));

        assert_icc_identical(&c);
        kamadak_check(&c);
        assert_no_exiftool_problems(&et, &c.path, &m);

        let r = &c.prepared.report;
        assert_eq!(
            r.capture_time.as_deref(),
            Some("2024:06:01 18:22:05.31 +02:00")
        );
        assert_eq!(r.camera.as_deref(), Some("Fictional Optics FX-1"));
        assert_eq!(r.lens.as_deref(), Some("Fictional 35mm F1.8"));
        assert!(r.source_had_location && !r.location_written);
        assert!(r.warnings.is_empty(), "{:?}", r.warnings);
        assert_eq!(
            r.written,
            ["EXIF", "Print resolution", "XMP", "IPTC", "Copyright"]
        );
        assert_eq!(
            r.removed,
            [
                "Serial numbers",
                "Location names",
                "Edit history",
                "GPS location"
            ]
        );
    }
}

#[test]
fn everything_on_keeps_location_serials_and_history() {
    let Some(et) = exiftool() else { return };
    let settings = MetadataSettings {
        location: true,
        serial_numbers: true,
        edit_history: true,
        ..Default::default()
    };
    for fixture in FULL {
        let c = convert(fixture, &settings, "all-on");
        let m = read_json(&et, &c.path, &[]);
        assert_capture_and_camera(&m);
        assert!((num(&m, "GPS:GPSLatitude") - 12.3456).abs() < 1e-4);
        assert!((num(&m, "GPS:GPSLongitude") - 123.4567).abs() < 1e-4);
        assert_eq!(s(&m, "GPS:GPSLongitudeRef"), "W");
        assert_eq!(num(&m, "GPS:GPSAltitude"), 34.0);
        assert!((num(&m, "XMP-exif:GPSLatitude") - 12.3456).abs() < 1e-3);
        assert_eq!(s(&m, "XMP-photoshop:City"), "Exampletown");
        assert_eq!(s(&m, "IPTC:City"), "Exampletown");
        assert_eq!(s(&m, "IPTC:Sub-location"), "Harbour");
        assert_eq!(s(&m, "ExifIFD:SerialNumber"), "FX1-000042");
        assert_eq!(s(&m, "ExifIFD:LensSerialNumber"), "L35-000007");
        assert_eq!(s(&m, "XMP-aux:SerialNumber"), "FX1-000042");
        assert_eq!(s(&m, "XMP-crs:Exposure2012"), "+0.35");
        assert_eq!(s(&m, "XMP-xmpMM:HistoryAction"), "saved");
        assert_storage_rebuilt(&m, c.prepared_dims().0, c.prepared_dims().1);
        assert_no_exiftool_problems(&et, &c.path, &m);
        let r = &c.prepared.report;
        assert!(r.location_written && r.source_had_location);
        assert_eq!(
            r.written,
            [
                "EXIF",
                "Print resolution",
                "XMP",
                "IPTC",
                "Copyright",
                "GPS location"
            ]
        );
        assert!(r.removed.is_empty(), "{:?}", r.removed);
    }
}

impl Converted {
    fn prepared_dims(&self) -> (u32, u32) {
        if self.source.orientation() >= 5 {
            (16, 24)
        } else {
            (24, 16)
        }
    }
}

/// Exif tags that every written Exif block has (rebuilt, not copied).
const EXIF_STRUCTURE: [&str; 13] = [
    "IFD0:Orientation",
    "IFD0:YCbCrPositioning",
    "ExifIFD:ExifVersion",
    "ExifIFD:FlashpixVersion",
    "ExifIFD:ComponentsConfiguration",
    "ExifIFD:ColorSpace",
    "ExifIFD:ExifImageWidth",
    "ExifIFD:ExifImageHeight",
    "InteropIFD:InteropIndex",
    "InteropIFD:InteropVersion",
    "IFD0:XResolution",
    "IFD0:YResolution",
    "IFD0:ResolutionUnit",
];

#[test]
fn exif_off_means_camera_data_off_everywhere() {
    let Some(et) = exiftool() else { return };
    for copyright in [true, false] {
        let settings = MetadataSettings {
            exif: false,
            location: true,
            copyright,
            ..Default::default()
        };
        for fixture in FULL {
            let c = convert(fixture, &settings, &format!("exif-off-{copyright}"));
            let m = read_json(&et, &c.path, &[]);
            if copyright {
                // A block with creator and copyright only; print resolution
                // then lives in IFD0, as with every Exif block.
                assert_eq!(s(&m, "IFD0:Artist"), "Erika Example");
                assert_eq!(s(&m, "IFD0:Copyright"), "(c) 2024 Erika Example");
                assert_eq!(num(&m, "IFD0:XResolution"), 300.0);
                assert_eq!(num(&m, "IFD0:ResolutionUnit"), 2.0);
                assert_absent(&m, |k| k.starts_with("JFIF:"), "JFIF");
            } else {
                assert!(c.prepared.exif.is_none());
                // Print resolution moves to JFIF.
                assert_eq!(num(&m, "JFIF:XResolution"), 300.0);
                assert_eq!(num(&m, "JFIF:ResolutionUnit"), 1.0);
            }
            assert_absent(
                &m,
                |k| {
                    (k.starts_with("IFD0:")
                        || k.starts_with("ExifIFD:")
                        || k.starts_with("InteropIFD:")
                        || k.starts_with("GPS:"))
                        && !EXIF_STRUCTURE.contains(&k)
                        && !matches!(k, "IFD0:ResolutionUnit" | "IFD0:Artist" | "IFD0:Copyright")
                },
                "camera EXIF",
            );
            assert_absent(
                &m,
                |k| k.starts_with("XMP-exif:") || k.starts_with("XMP-aux:"),
                "XMP camera mirrors",
            );
            assert!(!m.contains_key("XMP-tiff:Make") && !m.contains_key("XMP-tiff:Model"));
            // Location stays where it is not camera data.
            assert_eq!(s(&m, "XMP-photoshop:City"), "Exampletown");
            assert_eq!(s(&m, "IPTC:City"), "Exampletown");
            if copyright {
                assert_descriptive_xmp_and_iptc(&m);
            } else {
                assert_eq!(s(&m, "XMP-dc:Title"), "Lighthouse at dusk");
                assert_eq!(s(&m, "IPTC:Keywords"), "lighthouse, coast");
            }
            assert_no_exiftool_problems(&et, &c.path, &m);
            let r = &c.prepared.report;
            assert!(!r.location_written && r.capture_time.is_none() && r.camera.is_none());
            assert!(r.removed.contains(&"EXIF".to_string()));
            assert!(!r.written.contains(&"EXIF".to_string()));
            assert!(r.removed.contains(&"GPS location".to_string()));
            assert_eq!(r.written.contains(&"Copyright".to_string()), copyright);
            assert_eq!(r.removed.contains(&"Copyright".to_string()), !copyright);
        }
    }
}

/// A copy of lr-le.tif with every kind of creator and rights field
/// (fictional values), written with exiftool. One file per test: tests run
/// in parallel.
fn rights_fixture(et: &str, name: &str) -> PathBuf {
    let path = scratch_dir().join(format!("lr-le-rights-{name}.tif"));
    std::fs::copy(Path::new(FIXTURES).join("lr-le.tif"), &path).unwrap();
    let st = Command::new(et)
        .args([
            "-q",
            "-m",
            "-overwrite_original",
            "-XMP-xmpRights:Marked=True",
            "-XMP-xmpRights:UsageTerms=All rights reserved",
            "-XMP-xmpRights:WebStatement=https://example.com/rights",
            "-XMP-xmpRights:Owner=Erika Example",
            "-XMP-iptcCore:CreatorWorkEmail=erika@example.com",
            "-XMP-photoshop:Credit=Example Agency",
            "-XMP-photoshop:Source=Example Archive",
            // exifEX:Photographer (Exif 3.0) is unknown to older ExifTool
            // releases (CI: 12.76); unit tests in xmp.rs cover it.
            "-XMP-photoshop:AuthorsPosition=Photographer",
            "-XMP-plus:CopyrightOwnerName=Erika Example",
            "-IPTC:By-lineTitle=Photographer",
            "-IPTC:Credit=Example Agency",
            "-IPTC:Source=Example Archive",
            "-IPTC:Contact=erika@example.com",
            "-XMP-tiff:Artist=Erika Example",
            "-XMP-tiff:Copyright=(c) 2024 Erika Example",
            "-XMP-xmpDM:Artist=Erika Example",
            "-XMP-xmpDM:Copyright=(c) 2024 Erika Example",
            "-XMP-cc:AttributionName=Erika Example",
        ])
        .arg(&path)
        .status()
        .unwrap();
    assert!(st.success());
    path
}

/// Every creator and copyright field of [`rights_fixture`], as exiftool names them.
const RIGHTS: [(&str, &str); 23] = [
    ("IPTC:Contact", "erika@example.com"),
    ("XMP-tiff:Artist", "Erika Example"),
    ("XMP-tiff:Copyright", "(c) 2024 Erika Example"),
    ("XMP-xmpDM:Artist", "Erika Example"),
    ("XMP-xmpDM:Copyright", "(c) 2024 Erika Example"),
    ("XMP-cc:AttributionName", "Erika Example"),
    ("IFD0:Artist", "Erika Example"),
    ("IFD0:Copyright", "(c) 2024 Erika Example"),
    ("XMP-dc:Creator", "Erika Example"),
    ("XMP-dc:Rights", "(c) 2024 Erika Example"),
    ("XMP-xmpRights:Marked", "true"),
    ("XMP-xmpRights:UsageTerms", "All rights reserved"),
    ("XMP-xmpRights:WebStatement", "https://example.com/rights"),
    ("XMP-xmpRights:Owner", "Erika Example"),
    ("XMP-iptcCore:CreatorWorkEmail", "erika@example.com"),
    ("XMP-photoshop:Credit", "Example Agency"),
    ("XMP-photoshop:Source", "Example Archive"),
    ("XMP-photoshop:AuthorsPosition", "Photographer"),
    ("XMP-plus:CopyrightOwnerName", "Erika Example"),
    ("IPTC:By-line", "Erika Example"),
    ("IPTC:By-lineTitle", "Photographer"),
    ("IPTC:Credit", "Example Agency"),
    ("IPTC:CopyrightNotice", "(c) 2024 Erika Example"),
];

/// The web app's Minimal photo information: ICC profile and copyright only.
#[test]
fn minimal_keeps_profile_and_copyright_but_no_capture_data() {
    let Some(et) = exiftool() else { return };
    let minimal = MetadataSettings {
        icc: true,
        exif: false,
        location: false,
        xmp: false,
        edit_history: false,
        iptc: false,
        dpi: false,
        serial_numbers: false,
        copyright: true,
        people: false,
    };
    let input = rights_fixture(&et, "minimal");
    let c = convert_file(&input, &minimal, "minimal");
    let m = read_json(&et, &c.path, &[]);
    for (key, value) in RIGHTS {
        assert_eq!(s(&m, key), value, "{key}");
    }
    assert_eq!(s(&m, "IPTC:Source"), "Example Archive");
    assert_icc_identical(&c);
    // Nothing else: an allowlist of what may appear at all.
    let allowed = |k: &str| {
        RIGHTS.iter().any(|(r, _)| *r == k)
            || EXIF_STRUCTURE.contains(&k)
            || matches!(
                k,
                "IPTC:Source"
                    | "IPTC:CodedCharacterSet"
                    | "IPTC:ApplicationRecordVersion"
                    | "XMP-x:XMPToolkit"
                    | "SourceFile"
            )
            || ["File:", "System:", "ExifTool:", "Composite:", "ICC"]
                .iter()
                .any(|p| k.starts_with(p))
            // JFIF without density (aspect ratio only).
            || k.starts_with("JFIF:") && !k.contains("Resolution")
    };
    assert_absent(&m, |k| !allowed(k), "anything but profile and copyright");
    // dpi is off: Exif's mandatory resolution holds its default, not the
    // source's print resolution.
    assert_eq!(s(&m, "IFD0:XResolution"), "72");
    assert_eq!(s(&m, "IFD0:YResolution"), "72");
    for k in [
        "ExifIFD:DateTimeOriginal",
        "XMP-exif:DateTimeOriginal",
        "ExifIFD:ExposureTime",
        "ExifIFD:FNumber",
        "ExifIFD:ISO",
        "IFD0:Make",
        "IFD0:Model",
        "ExifIFD:LensModel",
        "XMP-xmp:CreateDate",
        "IPTC:Keywords",
    ] {
        assert!(!m.contains_key(k), "{k} must not be written in Minimal");
    }
    assert_no_exiftool_problems(&et, &c.path, &m);
    let r = &c.prepared.report;
    assert_eq!(r.written, ["Copyright"]);
    assert_eq!(
        r.removed,
        ["EXIF", "Print resolution", "XMP", "IPTC", "GPS location"]
    );
    assert!(r.capture_time.is_none() && r.camera.is_none() && r.warnings.is_empty());
}

#[test]
fn copyright_off_removes_creator_and_rights_from_every_container() {
    let Some(et) = exiftool() else { return };
    let input = rights_fixture(&et, "off");
    for container in [true, false] {
        let settings = MetadataSettings {
            exif: container,
            xmp: container,
            iptc: container,
            copyright: false,
            ..Default::default()
        };
        let c = convert_file(&input, &settings, &format!("no-copyright-{container}"));
        let m = read_json(&et, &c.path, &[]);
        for (key, _) in RIGHTS {
            assert!(!m.contains_key(key), "{key} must be removed");
        }
        assert_absent(
            &m,
            |k| {
                k.starts_with("XMP-xmpRights:")
                    || k.starts_with("XMP-plus:")
                    || k.starts_with("XMP-cc:")
                    || k.starts_with("XMP-iptcCore:Creator")
                    || matches!(k, "IPTC:Source" | "IPTC:Credit" | "XMP-photoshop:Source")
            },
            "creator and rights",
        );
        if container {
            // Everything else is still there.
            assert_capture_and_camera_without_copyright(&m);
            assert_eq!(s(&m, "XMP-dc:Title"), "Lighthouse at dusk");
            assert_eq!(s(&m, "IPTC:Keywords"), "lighthouse, coast");
            assert_no_exiftool_problems(&et, &c.path, &m);
        } else {
            assert!(c.prepared.exif.is_none() && c.prepared.xmp.is_none());
            assert!(c.prepared.iptc.is_none());
        }
        let r = &c.prepared.report;
        assert!(r.removed.contains(&"Copyright".to_string()), "{r:?}");
        assert!(!r.written.contains(&"Copyright".to_string()), "{r:?}");
    }
}

fn assert_capture_and_camera_without_copyright(m: &Map<String, Value>) {
    assert_eq!(s(m, "ExifIFD:DateTimeOriginal"), "2024:06:01 18:22:05");
    assert_eq!(s(m, "IFD0:Make"), "Fictional Optics");
    assert_eq!(s(m, "ExifIFD:LensModel"), "Fictional 35mm F1.8");
    assert!((num(m, "ExifIFD:ExposureTime") - 0.004).abs() < 1e-9);
    assert_eq!(s(m, "IFD0:ImageDescription"), "Lighthouse at dusk");
}

#[test]
fn pipeline_color_tags_agree_with_the_output_profile() {
    let Some(et) = exiftool() else { return };
    for (fixture, output, profile, index) in [
        ("lr-le.tif", "ProPhoto RGB", Some("uROM"), None),
        (
            "lr-be-rot6.tif",
            "Adobe RGB (1998)",
            Some("A98C"),
            Some("R03"),
        ),
        ("lr-be-rot6.tif", "sRGB", None, Some("R98")),
    ] {
        let tiff = std::fs::read(Path::new(FIXTURES).join(fixture)).unwrap();
        let mut settings = Settings::default();
        if output == "sRGB" {
            settings.color = ColorHandling::ConvertToSrgb;
            settings.metadata.icc = false;
        }
        let c = pixelpareto_core::convert(&tiff, &settings).unwrap();
        assert_eq!(c.report.color.output, output);
        let path = scratch_dir().join(format!("color-{output}.jpg"));
        std::fs::write(&path, &c.jpeg).unwrap();
        let m = read_json(&et, &path, &[]);
        assert_eq!(
            num(&m, "ExifIFD:ColorSpace"),
            if output == "sRGB" { 1.0 } else { 65535.0 }
        );
        assert_eq!(
            m.get("InteropIFD:InteropIndex").and_then(Value::as_str),
            index
        );
        if let Some(name) = profile {
            assert_eq!(s(&m, "ICC_Profile:ProfileDescription"), name);
        } else {
            assert_absent(&m, |k| k.starts_with("ICC"), "ICC (not requested)");
        }
        assert_no_exiftool_problems(&et, &path, &m);
    }
}

#[test]
fn bare_tiff_gets_jfif_density_only() {
    let Some(et) = exiftool() else { return };
    let c = convert("bare-le.tif", &MetadataSettings::default(), "defaults");
    assert!(c.prepared.exif.is_none() && c.prepared.xmp.is_none() && c.prepared.iptc.is_none());
    let m = read_json(&et, &c.path, &[]);
    assert_eq!(num(&m, "JFIF:XResolution"), 300.0);
    assert_eq!(num(&m, "JFIF:YResolution"), 300.0);
    assert_eq!(num(&m, "JFIF:ResolutionUnit"), 1.0);
    assert_absent(
        &m,
        |k| k.starts_with("IFD0:") || k.starts_with("XMP"),
        "EXIF/XMP",
    );
    assert_no_exiftool_problems(&et, &c.path, &m);
    assert_eq!(c.prepared.report.written, ["Print resolution"]);

    let c = convert(
        "bare-le.tif",
        &MetadataSettings {
            dpi: false,
            ..Default::default()
        },
        "nodpi",
    );
    let m = read_json(&et, &c.path, &[]);
    assert_eq!(num(&m, "JFIF:ResolutionUnit"), 0.0);
    assert_eq!(c.prepared.report.removed, ["Print resolution"]);
}

#[test]
fn all_off_writes_only_jfif() {
    let Some(et) = exiftool() else { return };
    let off = MetadataSettings {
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
    let c = convert("lr-le.tif", &off, "all-off");
    let m = read_json(&et, &c.path, &[]);
    assert_absent(
        &m,
        |k| {
            !(k.starts_with("File:")
                || k.starts_with("System:")
                || k.starts_with("ExifTool:")
                || k.starts_with("JFIF:")
                || k.starts_with("Composite:")
                || k == "SourceFile")
        },
        "any metadata",
    );
    assert_no_exiftool_problems(&et, &c.path, &m);
}

/// Real Lightroom TIFF exports lack the Exif tags that are mandatory only for
/// compressed (JPEG) data (ComponentsConfiguration, FlashpixVersion);
/// ExifTool-written fixtures have them. Strip them to mimic Lightroom and
/// check the JPEG still validates cleanly.
#[test]
fn lightroom_style_source_without_jpeg_only_tags_validates() {
    let Some(et) = exiftool() else { return };
    let dir = scratch_dir();
    let src = dir.join("lr-like-stripped.tif");
    std::fs::copy(Path::new(FIXTURES).join("lr-le.tif"), &src).unwrap();
    let st = std::process::Command::new(&et)
        .args([
            "-q",
            "-overwrite_original",
            "-ComponentsConfiguration=",
            "-FlashpixVersion=",
            "-ExifIFD:ColorSpace=",
        ])
        .arg(&src)
        .status()
        .unwrap();
    assert!(st.success());
    let tiff = std::fs::read(&src).unwrap();
    let source = SourceMetadata::from_tiff(&tiff).unwrap();
    let exif = source.exif.as_ref().expect("Exif IFD");
    assert!(
        exif.get(0x9101).is_none() && exif.get(0xA000).is_none() && exif.get(0xA001).is_none(),
        "tags not stripped"
    );
    let c = pixelpareto_core::convert(&tiff, &Settings::default()).unwrap();
    let path = dir.join("lr-like-stripped.jpg");
    std::fs::write(&path, &c.jpeg).unwrap();
    let v = read_json(&et, &path, &["-validate", "-warning"]);
    assert_eq!(s(&v, "ExifTool:Validate"), "0 0 0", "{v:?}");
    let m = read_json(&et, &path, &[]);
    assert_eq!(num(&m, "ExifIFD:ColorSpace"), 65535.0);
    assert_eq!(s(&m, "ExifIFD:ComponentsConfiguration"), "1 2 3 0");
}

/// A copy of bare-le.tif with an XMP packet shaped like darktable's TIFF
/// export with "develop history" on (its default): `darktable:*` history
/// next to descriptive metadata (fictional values). ExifTool has no
/// writable darktable table, so the whole packet is written with `-XMP<=`.
fn darktable_fixture(et: &str, name: &str, params_bytes: usize) -> PathBuf {
    let dir = scratch_dir();
    let packet = format!(
        r#"<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="XMP Core 4.4.0-Exiv2">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    xmlns:darktable="http://darktable.sf.net/"
   xmp:Rating="3"
   xmpMM:DerivedFrom="DSC_0001.NEF"
   darktable:xmp_version="5"
   darktable:raw_params="0"
   darktable:auto_presets_applied="1"
   darktable:history_end="2"
   darktable:iop_order_version="4">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Lighthouse at dusk</rdf:li></rdf:Alt></dc:title>
   <dc:subject><rdf:Bag><rdf:li>lighthouse</rdf:li><rdf:li>coast</rdf:li></rdf:Bag></dc:subject>
   <lr:hierarchicalSubject><rdf:Bag><rdf:li>places|lighthouse</rdf:li></rdf:Bag></lr:hierarchicalSubject>
   <darktable:masks_history><rdf:Seq/></darktable:masks_history>
   <darktable:history>
    <rdf:Seq>
     <rdf:li darktable:num="0" darktable:operation="exposure" darktable:enabled="1"
      darktable:modversion="6" darktable:params="{}" darktable:multi_name=""
      darktable:multi_priority="0" darktable:blendop_version="14"
      darktable:blendop_params="gz12eJxjYGBgkGAAgRNODESDBnsIHll8ANNSGQM="/>
     <rdf:li darktable:num="1" darktable:operation="colorbalancergb" darktable:enabled="1"
      darktable:modversion="5" darktable:params="0000803f" darktable:multi_name=""
      darktable:multi_priority="0" darktable:blendop_version="14"
      darktable:blendop_params="gz12eJxjYGBgkGAAgRNODESDBnsIHll8ANNSGQM="/>
    </rdf:Seq>
   </darktable:history>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#,
        "0".repeat(params_bytes)
    );
    let xmp = dir.join(format!("darktable-{name}.xmp"));
    std::fs::write(&xmp, packet).unwrap();
    let path = dir.join(format!("darktable-{name}.tif"));
    std::fs::copy(Path::new(FIXTURES).join("bare-le.tif"), &path).unwrap();
    let st = Command::new(et)
        .args(["-q", "-m", "-overwrite_original"])
        .arg(format!("-XMP<={}", xmp.display()))
        .arg(&path)
        .status()
        .unwrap();
    assert!(st.success());
    // The fixture really carries the history (as ExifTool reads it).
    let m = read_json(et, &path, &[]);
    assert!(
        m.keys().any(|k| k.starts_with("XMP-darktable:")),
        "{}",
        keys(&m)
    );
    path
}

fn convert_darktable(
    et: &str,
    src: &Path,
    edit_history: bool,
) -> (Map<String, Value>, Vec<String>, Vec<String>) {
    let settings = Settings {
        metadata: MetadataSettings {
            edit_history,
            ..Default::default()
        },
        ..Default::default()
    };
    let out = pixelpareto_core::convert(&std::fs::read(src).unwrap(), &settings).unwrap();
    let path = src.with_extension(format!("history-{edit_history}.jpg"));
    std::fs::write(&path, &out.jpeg).unwrap();
    let m = read_json(et, &path, &[]);
    assert_no_exiftool_problems(et, &path, &m);
    (m, out.report.metadata.removed, out.report.warnings)
}

#[test]
fn darktable_develop_history_follows_the_edit_history_switch() {
    let Some(et) = exiftool() else { return };
    let src = darktable_fixture(&et, "small", 64);

    // Default (edit history off): every darktable property is gone, the
    // descriptive metadata stays.
    let (m, removed, warnings) = convert_darktable(&et, &src, false);
    assert_absent(&m, |k| k.starts_with("XMP-darktable:"), "darktable history");
    assert!(!m.contains_key("XMP-xmpMM:DerivedFrom"), "{}", keys(&m));
    assert_eq!(s(&m, "XMP-dc:Title"), "Lighthouse at dusk");
    assert_eq!(s(&m, "XMP-dc:Subject"), "lighthouse, coast");
    assert_eq!(s(&m, "XMP-lr:HierarchicalSubject"), "places|lighthouse");
    assert_eq!(num(&m, "XMP-xmp:Rating"), 3.0);
    assert!(removed.contains(&"Edit history".to_string()), "{removed:?}");
    assert!(warnings.is_empty(), "{warnings:?}");

    // Edit history on: kept.
    let (m, removed, _) = convert_darktable(&et, &src, true);
    assert!(
        m.keys().any(|k| k.starts_with("XMP-darktable:History")),
        "{}",
        keys(&m)
    );
    assert!(!removed.contains(&"Edit history".to_string()));

    // A history too large for one APP1 segment is dropped on its own; the
    // title and keywords survive (before darktable counted as history, the
    // whole packet was lost).
    let big = darktable_fixture(&et, "big", 70_000);
    let (m, removed, warnings) = convert_darktable(&et, &big, true);
    assert_absent(&m, |k| k.starts_with("XMP-darktable:"), "darktable history");
    assert_eq!(s(&m, "XMP-dc:Title"), "Lighthouse at dusk");
    assert!(removed.contains(&"Edit history".to_string()), "{removed:?}");
    assert!(
        warnings.iter().any(|w| w.contains("edit history dropped")),
        "{warnings:?}"
    );
}

/// A copy of bare-le.tif with people tags as photo editors write them
/// (fictional names): Lightroom's face regions (`mwg-rs:Regions`) and
/// IPTC Extension persons and regions, plus Windows Photo Gallery and
/// ACDSee regions.
fn people_fixture(et: &str) -> PathBuf {
    let dir = scratch_dir();
    let packet = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
    xmlns:mwg-rs="http://www.metadataworkinggroup.com/schemas/regions/"
    xmlns:stDim="http://ns.adobe.com/xap/1.0/sType/Dimensions#"
    xmlns:stArea="http://ns.adobe.com/xmp/sType/Area#"
    xmlns:MP="http://ns.microsoft.com/photo/1.2/"
    xmlns:MPRI="http://ns.microsoft.com/photo/1.2/t/RegionInfo#"
    xmlns:MPReg="http://ns.microsoft.com/photo/1.2/t/Region#"
    xmlns:acdsee-rs="http://ns.acdsee.com/regions/"
   xmp:Rating="4">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Picnic by the lighthouse</rdf:li></rdf:Alt></dc:title>
   <dc:subject><rdf:Bag><rdf:li>picnic</rdf:li></rdf:Bag></dc:subject>
   <Iptc4xmpExt:PersonInImage><rdf:Bag><rdf:li>Erika Muster</rdf:li></rdf:Bag></Iptc4xmpExt:PersonInImage>
   <Iptc4xmpExt:PersonInImageWDetails><rdf:Bag><rdf:li rdf:parseType="Resource">
    <Iptc4xmpExt:PersonName><rdf:Alt><rdf:li xml:lang="x-default">Erika Muster</rdf:li></rdf:Alt></Iptc4xmpExt:PersonName>
   </rdf:li></rdf:Bag></Iptc4xmpExt:PersonInImageWDetails>
   <Iptc4xmpExt:ImageRegion><rdf:Bag><rdf:li rdf:parseType="Resource">
    <Iptc4xmpExt:Name><rdf:Alt><rdf:li xml:lang="x-default">Erika Muster</rdf:li></rdf:Alt></Iptc4xmpExt:Name>
   </rdf:li></rdf:Bag></Iptc4xmpExt:ImageRegion>
   <acdsee-rs:Regions rdf:parseType="Resource"><acdsee-rs:RegionList><rdf:Bag><rdf:li rdf:parseType="Resource">
    <acdsee-rs:Name>Erika Muster</acdsee-rs:Name>
    <acdsee-rs:Type>Face</acdsee-rs:Type>
   </rdf:li></rdf:Bag></acdsee-rs:RegionList></acdsee-rs:Regions>
   <mwg-rs:Regions rdf:parseType="Resource">
    <mwg-rs:AppliedToDimensions stDim:w="64" stDim:h="48" stDim:unit="pixel"/>
    <mwg-rs:RegionList><rdf:Bag><rdf:li rdf:parseType="Resource">
     <mwg-rs:Name>Erika Muster</mwg-rs:Name>
     <mwg-rs:Type>Face</mwg-rs:Type>
     <mwg-rs:Area stArea:x="0.5" stArea:y="0.4" stArea:w="0.1" stArea:h="0.2" stArea:unit="normalized"/>
    </rdf:li></rdf:Bag></mwg-rs:RegionList>
   </mwg-rs:Regions>
   <MP:RegionInfo rdf:parseType="Resource"><MPRI:Regions><rdf:Bag><rdf:li rdf:parseType="Resource">
    <MPReg:PersonDisplayName>Erika Muster</MPReg:PersonDisplayName>
    <MPReg:Rectangle>0.45, 0.3, 0.1, 0.2</MPReg:Rectangle>
   </rdf:li></rdf:Bag></MPRI:Regions></MP:RegionInfo>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#;
    let xmp = dir.join("people.xmp");
    std::fs::write(&xmp, packet).unwrap();
    let path = dir.join("people.tif");
    std::fs::copy(Path::new(FIXTURES).join("bare-le.tif"), &path).unwrap();
    let st = Command::new(et)
        .args(["-q", "-m", "-overwrite_original"])
        .arg(format!("-XMP<={}", xmp.display()))
        .arg(&path)
        .status()
        .unwrap();
    assert!(st.success());
    // ExifTool reads every kind of people tag from the fixture.
    let m = read_json(et, &path, &[]);
    assert_people_named(&m);
    path
}

/// Every kind of people tag in the fixture names Erika Muster, counted per
/// ExifTool group by value: tag names differ between ExifTool releases
/// (CI's 12.76 names ACDSee regions `RegionsRegionListName`, 13.x
/// `ACDSeeRegionName`).
fn assert_people_named(m: &Map<String, Value>) {
    let named = |group: &str| {
        m.iter()
            .filter(|(k, v)| {
                k.starts_with(group)
                    && match v {
                        Value::Array(a) => a.iter().any(|x| x == "Erika Muster"),
                        v => *v == "Erika Muster",
                    }
            })
            .count()
    };
    // PersonInImage, PersonInImageWDetails and ImageRegion.
    assert_eq!(named("XMP-iptcExt:"), 3, "{}", keys(m));
    for group in ["XMP-mwg-rs:", "XMP-MP:", "XMP-acdsee-rs:"] {
        assert_eq!(named(group), 1, "{group}\n{}", keys(m));
    }
}

#[test]
fn people_tags_follow_the_people_switch() {
    let Some(et) = exiftool() else { return };
    let src = people_fixture(&et);
    let run = |people: bool| {
        let settings = Settings {
            metadata: MetadataSettings {
                people,
                ..Default::default()
            },
            ..Default::default()
        };
        let out = pixelpareto_core::convert(&std::fs::read(&src).unwrap(), &settings).unwrap();
        let path = src.with_extension(format!("people-{people}.jpg"));
        std::fs::write(&path, &out.jpeg).unwrap();
        let m = read_json(&et, &path, &[]);
        assert_no_exiftool_problems(&et, &path, &m);
        (m, out.report.metadata.removed)
    };

    // Default (off): no name and no region anywhere; the rest of the XMP stays.
    let (m, removed) = run(false);
    let all = serde_json::to_string(&m).unwrap();
    assert!(!all.contains("Erika"), "{}", keys(&m));
    assert_absent(
        &m,
        |k| {
            k.starts_with("XMP-mwg-rs:")
                || k.starts_with("XMP-MP:")
                || k.starts_with("XMP-acdsee-rs:")
                || k.contains("Person")
                || k.contains("Region")
        },
        "people tags",
    );
    assert_eq!(s(&m, "XMP-dc:Title"), "Picnic by the lighthouse");
    assert_eq!(s(&m, "XMP-dc:Subject"), "picnic");
    assert_eq!(num(&m, "XMP-xmp:Rating"), 4.0);
    assert!(removed.contains(&"People tags".to_string()), "{removed:?}");

    // On: kept as written.
    let (m, removed) = run(true);
    assert_people_named(&m);
    assert_eq!(s(&m, "XMP-mwg-rs:RegionType"), "Face");
    assert_eq!(num(&m, "XMP-mwg-rs:RegionAreaX"), 0.5);
    assert!(!removed.contains(&"People tags".to_string()), "{removed:?}");
}

#[test]
fn iptc_previews_are_removed_from_both_tiff_carriers() {
    use tiff::encoder::{TiffEncoder, colortype};
    use tiff::tags::Tag;

    let Some(et) = exiftool() else { return };
    let preview = convert(
        "lr-le.tif",
        &MetadataSettings {
            location: true,
            ..Default::default()
        },
        "preview",
    );
    let tags = read_json(&et, &preview.path, &[]);
    assert!(tags.contains_key("GPS:GPSLatitude") && tags.contains_key("GPS:GPSLongitude"));

    let mut iim = Vec::new();
    for (id, value) in [
        (25, &b"coast"[..]),
        (200, &[0, 11]),
        (201, &[0, 1]),
        (202, preview.jpeg.as_slice()),
    ] {
        iim.extend([0x1c, 2, id]);
        iim.extend(u16::try_from(value.len()).unwrap().to_be_bytes());
        iim.extend(value);
    }
    let photoshop = metadata::iptc::app13_payload(&iim);
    iim.resize(iim.len().next_multiple_of(4), 0);
    for tag in [33723, 34377] {
        let mut buf = std::io::Cursor::new(Vec::new());
        let mut encoder = TiffEncoder::new(&mut buf).unwrap();
        let mut image = encoder.new_image::<colortype::RGB8>(24, 16).unwrap();
        if tag == 33723 {
            let words: Vec<_> = iim
                .as_chunks::<4>()
                .0
                .iter()
                .copied()
                .map(u32::from_ne_bytes)
                .collect();
            image
                .encoder()
                .write_tag(Tag::Unknown(tag), &words[..])
                .unwrap();
        } else {
            image
                .encoder()
                .write_tag(Tag::Unknown(tag), &photoshop[14..])
                .unwrap();
        }
        image.write_data(&[128; 24 * 16 * 3]).unwrap();
        let input = scratch_dir().join(format!("preview-{tag}.tif"));
        std::fs::write(&input, buf.get_ref()).unwrap();
        let extract = |path: &Path| {
            let result = Command::new(&et)
                .args(["-b", "-ObjectPreviewData"])
                .arg(path)
                .output()
                .unwrap();
            assert!(result.status.success());
            result.stdout
        };
        assert!(
            extract(&input) == preview.jpeg,
            "missing source preview in tag {tag}"
        );
        let c = pixelpareto_core::convert(buf.get_ref(), &Default::default()).unwrap();
        assert!(
            c.report
                .metadata
                .removed
                .contains(&"IPTC preview".to_string())
        );
        let path = scratch_dir().join(format!("preview-{tag}.jpg"));
        std::fs::write(&path, &c.jpeg).unwrap();
        let m = read_json(&et, &path, &[]);
        assert_eq!(s(&m, "IPTC:Keywords"), "coast");
        assert_absent(
            &m,
            |k| k.contains("Preview") || k.contains("GPS"),
            "embedded preview",
        );
        assert!(extract(&path).is_empty());
    }
}

#[test]
fn rotated_print_resolution_follows_pixels_in_all_containers() {
    use tiff::encoder::{Rational, TiffEncoder, colortype};
    use tiff::tags::{ResolutionUnit, Tag};

    let Some(et) = exiftool() else { return };
    let xmp = br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:t="http://ns.adobe.com/tiff/1.0/" t:XResolution="300/1" t:ResolutionUnit="2">
<t:YResolution>150/1</t:YResolution></rdf:Description></rdf:RDF>"#;
    let mut buf = std::io::Cursor::new(Vec::new());
    let mut encoder = TiffEncoder::new(&mut buf).unwrap();
    let mut image = encoder.new_image::<colortype::RGB8>(32, 16).unwrap();
    image.resolution_unit(ResolutionUnit::Inch);
    image.x_resolution(Rational { n: 300, d: 1 });
    image.y_resolution(Rational { n: 150, d: 1 });
    image.encoder().write_tag(Tag::Orientation, 6u16).unwrap();
    image.encoder().write_tag(Tag::Make, "Fictional").unwrap();
    image
        .encoder()
        .write_tag(Tag::Unknown(700), &xmp[..])
        .unwrap();
    image.write_data(&[128; 32 * 16 * 3]).unwrap();
    for (exif, group) in [(true, "IFD0"), (false, "JFIF")] {
        let mut settings = Settings::default();
        settings.metadata.exif = exif;
        let c = pixelpareto_core::convert(buf.get_ref(), &settings).unwrap();
        let path = scratch_dir().join(format!("resolution-{group}.jpg"));
        std::fs::write(&path, &c.jpeg).unwrap();
        let m = read_json(&et, &path, &[]);
        assert_eq!(num(&m, "File:ImageWidth"), 16.0);
        assert_eq!(num(&m, "File:ImageHeight"), 32.0);
        for prefix in [group, "XMP-tiff"] {
            assert_eq!(num(&m, &format!("{prefix}:XResolution")), 150.0);
            assert_eq!(num(&m, &format!("{prefix}:YResolution")), 300.0);
        }
        if exif {
            assert_eq!(num(&m, "ExifIFD:ColorSpace"), 1.0);
            assert_eq!(s(&m, "InteropIFD:InteropIndex"), "R98");
        }
    }
}

const FACTS: OutputFacts = OutputFacts {
    width: 24,
    height: 16,
    color_space: OutputColorSpace::Other,
    axes_swapped: false,
    grayscale: false,
};

fn write_metadata(name: &str, prepared: &PreparedMetadata) -> PathBuf {
    let path = scratch_dir().join(format!("{name}.jpg"));
    let jpeg = metadata::inject(
        &tiny_jpeg(24, 16),
        prepared,
        Some(pixelpareto_core::color::compact::PROPHOTO),
    )
    .unwrap();
    std::fs::write(&path, jpeg).unwrap();
    path
}

#[test]
fn vendor_and_nested_xmp_privacy_survives_history_opt_in() {
    let Some(et) = exiftool() else { return };
    let packet = br#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about=""
 xmlns:drone-dji="http://www.dji.com/drone-dji/1.0/"
 xmlns:mm="http://ns.adobe.com/xap/1.0/mm/"
 xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
 xmlns:g="http://ns.adobe.com/exif/1.0&#47;"
 xmlns:ps="http://ns.adobe.com/photoshop/1.0&#x2f;"
 xmlns:t="http://ns.adobe.com/tiff/1.0/"
 drone-dji:GpsLatitude="+12.3456" drone-dji:GpsLongitude="-123.4567"
 drone-dji:AbsoluteAltitude="42" drone-dji:FlightYawDegree="7"
 drone-dji:CameraSerialNumber="TEST-001" g:GPSLatitude="12,20N" g:GPSLongitude="123,27W"
 ps:City="Exampletown" ps:ICCProfile="sRGB" g:ColorSpace="1"
 g:ComponentsConfiguration="4 5 6 0" g:CompressedBitsPerPixel="16/1" t:YCbCrPositioning="2">
 <drone-dji:RelativeAltitude>34</drone-dji:RelativeAltitude>
 <mm:Pantry><rdf:Bag><rdf:li rdf:parseType="Resource" g:GPSLatitude="12,20N" g:GPSLongitude="123,27W" aux:SerialNumber="TEST-002"/></rdf:Bag></mm:Pantry>
 <drone-dji:Struct rdf:parseType="Resource" aux:SerialNumber="TEST-003"><ps:City>Exampletown</ps:City><g:GPSLatitude>12,20N</g:GPSLatitude></drone-dji:Struct>
</rdf:Description></rdf:RDF>"#;
    let control = PreparedMetadata {
        xmp: Some(packet.to_vec()),
        ..Default::default()
    };
    let before = read_json(&et, &write_metadata("vendor-source", &control), &[]);
    for field in ["latitude", "longitude", "serialnumber"] {
        assert!(
            before
                .keys()
                .any(|k| k.starts_with("XMP-drone-dji:") && k.to_ascii_lowercase().contains(field)),
            "{}",
            keys(&before)
        );
    }
    let source = SourceMetadata {
        xmp: control.xmp,
        ..Default::default()
    };
    let settings = MetadataSettings {
        edit_history: true,
        ..Default::default()
    };
    let p = metadata::prepare(&source, &settings, &FACTS);
    assert!(p.report.source_had_location && !p.report.location_written);
    assert!(p.report.removed.contains(&"Serial numbers".to_string()));
    assert!(p.report.warnings.is_empty(), "{:?}", p.report);
    let path = write_metadata("vendor", &p);
    let m = read_json(&et, &path, &[]);
    assert_eq!(num(&m, "XMP-drone-dji:FlightYawDegree"), 7.0);
    assert_absent(
        &m,
        |k| {
            k.starts_with("XMP")
                && [
                    "gps",
                    "latitude",
                    "longitude",
                    "altitude",
                    "serialnumber",
                    "city",
                    "pantry",
                    "iccprofile",
                    "componentsconfiguration",
                    "compressedbitsperpixel",
                    "ycbcrpositioning",
                ]
                .iter()
                .any(|name| k.to_lowercase().contains(name))
        },
        "private or stale XMP",
    );
    let xml = String::from_utf8(p.xmp.unwrap()).unwrap();
    assert!(xml.contains(r#"g:ColorSpace="65535""#));
    assert!(!xml.contains("TEST-") && !xml.contains("Exampletown"));
}

#[test]
fn unicode_comments_and_gps_text_follow_byte_order_and_bom() {
    use metadata::{ByteOrder, Ifd, IfdEntry};
    let Some(et) = exiftool() else { return };
    for order in [ByteOrder::BigEndian, ByteOrder::LittleEndian] {
        let field = |tag, bom| {
            let mut value = b"UNICODE\0".to_vec();
            // The BOM, when present, deliberately contradicts the TIFF.
            let big = (order == ByteOrder::BigEndian) != bom;
            if bom {
                value.extend(if big { [0xfe, 0xff] } else { [0xff, 0xfe] });
            }
            for ch in "日本語".encode_utf16() {
                value.extend(if big {
                    ch.to_be_bytes()
                } else {
                    ch.to_le_bytes()
                });
            }
            IfdEntry {
                tag,
                field_type: 7,
                count: value.len() as u32,
                value,
            }
        };
        for bom in [false, true] {
            let source = SourceMetadata {
                byte_order: Some(order),
                exif: Some(Ifd {
                    entries: vec![field(0x9286, bom)],
                }),
                gps: Some(Ifd {
                    entries: vec![field(0x001B, bom), field(0x001C, bom)],
                }),
                ..Default::default()
            };
            let settings = MetadataSettings {
                location: true,
                ..Default::default()
            };
            let p = metadata::prepare(&source, &settings, &FACTS);
            let path = write_metadata(&format!("unicode-{order:?}-{bom}"), &p);
            let m = read_json(&et, &path, &[]);
            for key in [
                "ExifIFD:UserComment",
                "GPS:GPSProcessingMethod",
                "GPS:GPSAreaInformation",
            ] {
                assert_eq!(s(&m, key), "日本語", "{key}, {order:?}, BOM={bom}");
            }
            let bytes = p.exif.unwrap();
            let text = b"UNICODE\0\xe5\x65\x2c\x67\x9e\x8a";
            assert_eq!(bytes.windows(text.len()).filter(|w| w == text).count(), 3);
        }
    }
}

#[test]
fn misplaced_tags_and_oversized_copyright_do_not_displace_capture_time() {
    use metadata::IfdEntry;
    let Some(et) = exiftool() else { return };
    let tiff = std::fs::read(Path::new(FIXTURES).join("lr-le.tif")).unwrap();
    let mut source = SourceMetadata::from_tiff(&tiff).unwrap();
    let copyright = source
        .ifd0
        .entries
        .iter_mut()
        .find(|e| e.tag == 0x8298)
        .unwrap();
    copyright.value = vec![b'x'; 66_000];
    copyright.count = 66_000;
    let mut misplaced = vec![
        IfdEntry {
            tag: 0xC62F,
            field_type: 2,
            count: 8,
            value: b"TEST-SN\0".to_vec(),
        },
        IfdEntry {
            tag: 0x0112,
            field_type: 3,
            count: 1,
            value: 6u16.to_le_bytes().to_vec(),
        },
    ];
    // Storage tags (BitsPerSample, Compression, StripOffsets) as a TIFF
    // writer would store them (the parser does not keep IFD0's own).
    let shorts = |v: &[u16]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
    for (tag, field_type, count, value) in [
        (258u16, 3u16, 3u32, shorts(&[16, 16, 16])),
        (259, 3, 1, shorts(&[1])),
        (
            273,
            4,
            2,
            [8u32, 4096].iter().flat_map(|x| x.to_le_bytes()).collect(),
        ),
    ] {
        misplaced.push(IfdEntry {
            tag,
            field_type,
            count,
            value,
        });
    }
    for dir in [&mut source.exif, &mut source.gps, &mut source.interop] {
        dir.as_mut().unwrap().entries.extend_from_slice(&misplaced);
    }
    let settings = MetadataSettings {
        location: true,
        ..Default::default()
    };
    let p = metadata::prepare(&source, &settings, &FACTS);
    assert_eq!(
        p.report.capture_time.as_deref(),
        Some("2024:06:01 18:22:05.31 +02:00")
    );
    assert!(p.report.warnings.iter().any(|w| w.contains("Copyright")));
    let path = write_metadata("oversize", &p);
    let m = read_json(&et, &path, &["-u"]);
    assert_eq!(s(&m, "IFD0:Copyright").len(), 4095);
    assert_eq!(s(&m, "ExifIFD:DateTimeOriginal"), "2024:06:01 18:22:05");
    assert_absent(&m, |k| k.contains("SerialNumber"), "serials");
    for group in ["ExifIFD", "InteropIFD", "GPS"] {
        for tag in [
            "BitsPerSample",
            "Compression",
            "StripOffsets",
            "Orientation",
        ] {
            assert!(!m.contains_key(&format!("{group}:{tag}")), "{group}:{tag}");
        }
    }
    assert_storage_rebuilt(&m, 24, 16);
    assert_no_exiftool_problems(&et, &path, &m);
}
