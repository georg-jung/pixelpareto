//! Cross-implementation check of the metadata module: fixture TIFFs (made
//! with exiftool, see scripts/make-metadata-fixtures.sh) go through
//! `from_tiff` → `prepare` → `inject` into a real zenjpeg JPEG, and the
//! result is read back with exiftool, kamadak-exif and the zenjpeg decoder.
//!
//! Skipped (with a note on stderr) when exiftool is not installed, unless
//! `PIXELPARETO_REQUIRE_EXIFTOOL=1`. `EXIFTOOL` overrides the binary.

use std::path::{Path, PathBuf};
use std::process::Command;

use pixelpareto_core::metadata::{
    self, OutputFacts, PreparedMetadata, SourceMetadata, jpeg_segments,
};
use pixelpareto_core::settings::MetadataSettings;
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

fn convert(
    fixture: &str,
    settings: &MetadataSettings,
    converted_to_srgb: bool,
    tag: &str,
) -> Converted {
    let tiff = std::fs::read(Path::new(FIXTURES).join(fixture)).unwrap();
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
        converted_to_srgb,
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

fn assert_no_exiftool_problems(exiftool: &str, c: &Converted, m: &Map<String, Value>) {
    assert_absent(
        m,
        |k| k == "ExifTool:Warning" || k == "ExifTool:Error",
        "exiftool warnings/errors",
    );
    let v = read_json(exiftool, &c.path, &["-validate", "-warning"]);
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
            c.path.display()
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
        c.path.display()
    );
    assert_eq!(
        counts[1],
        counts[2],
        "non-minor validation warnings in {}: {warnings:?}",
        c.path.display()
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
        let c = convert(fixture, &MetadataSettings::default(), false, "defaults");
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
        assert!(m.contains_key("XMP-xmpMM:DocumentID"));

        assert_icc_identical(&c);
        kamadak_check(&c);
        assert_no_exiftool_problems(&et, &c, &m);

        let r = &c.prepared.report;
        assert_eq!(
            r.capture_time.as_deref(),
            Some("2024:06:01 18:22:05.31 +02:00")
        );
        assert_eq!(r.camera.as_deref(), Some("Fictional Optics FX-1"));
        assert_eq!(r.lens.as_deref(), Some("Fictional 35mm F1.8"));
        assert!(r.source_had_location && !r.location_written);
        assert!(r.warnings.is_empty(), "{:?}", r.warnings);
        assert_eq!(r.written, ["EXIF", "Print resolution", "XMP", "IPTC"]);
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
        let c = convert(fixture, &settings, false, "all-on");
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
        assert_no_exiftool_problems(&et, &c, &m);
        let r = &c.prepared.report;
        assert!(r.location_written && r.source_had_location);
        assert_eq!(
            r.written,
            ["EXIF", "Print resolution", "XMP", "IPTC", "GPS location"]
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

#[test]
fn exif_off_means_camera_data_off_everywhere() {
    let Some(et) = exiftool() else { return };
    let settings = MetadataSettings {
        exif: false,
        location: true,
        ..Default::default()
    };
    for fixture in FULL {
        let c = convert(fixture, &settings, false, "exif-off");
        let m = read_json(&et, &c.path, &[]);
        assert_absent(
            &m,
            |k| k.starts_with("IFD0:") || k.starts_with("ExifIFD:") || k.starts_with("GPS:"),
            "EXIF",
        );
        assert_absent(
            &m,
            |k| k.starts_with("XMP-exif:") || k.starts_with("XMP-aux:"),
            "XMP camera mirrors",
        );
        assert!(!m.contains_key("XMP-tiff:Make") && !m.contains_key("XMP-tiff:Model"));
        // Print resolution moves to JFIF.
        assert_eq!(num(&m, "JFIF:XResolution"), 300.0);
        assert_eq!(num(&m, "JFIF:ResolutionUnit"), 1.0);
        // Location stays where it is not camera data.
        assert_eq!(s(&m, "XMP-photoshop:City"), "Exampletown");
        assert_eq!(s(&m, "IPTC:City"), "Exampletown");
        assert_descriptive_xmp_and_iptc(&m);
        assert_no_exiftool_problems(&et, &c, &m);
        let r = &c.prepared.report;
        assert!(!r.location_written && r.capture_time.is_none() && r.camera.is_none());
        assert!(r.removed.contains(&"EXIF".to_string()));
        assert!(r.removed.contains(&"GPS location".to_string()));
    }
}

#[test]
fn converted_to_srgb_updates_color_tags() {
    let Some(et) = exiftool() else { return };
    let c = convert(
        "lr-be-rot6.tif",
        &MetadataSettings {
            icc: false,
            ..Default::default()
        },
        true,
        "srgb",
    );
    let m = read_json(&et, &c.path, &[]);
    assert_eq!(num(&m, "ExifIFD:ColorSpace"), 1.0);
    assert_eq!(s(&m, "InteropIFD:InteropIndex"), "R98");
    assert_absent(&m, |k| k.starts_with("ICC"), "ICC (not requested)");
    assert_no_exiftool_problems(&et, &c, &m);
    // Without conversion the source's values stay.
    let c = convert(
        "lr-be-rot6.tif",
        &MetadataSettings::default(),
        false,
        "wide",
    );
    let m = read_json(&et, &c.path, &[]);
    assert_eq!(num(&m, "ExifIFD:ColorSpace"), 65535.0);
    assert_eq!(s(&m, "InteropIFD:InteropIndex"), "R03");
}

#[test]
fn bare_tiff_gets_jfif_density_only() {
    let Some(et) = exiftool() else { return };
    let c = convert(
        "bare-le.tif",
        &MetadataSettings::default(),
        false,
        "defaults",
    );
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
    assert_no_exiftool_problems(&et, &c, &m);
    assert_eq!(c.prepared.report.written, ["Print resolution"]);

    let c = convert(
        "bare-le.tif",
        &MetadataSettings {
            dpi: false,
            ..Default::default()
        },
        false,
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
    };
    let c = convert("lr-le.tif", &off, false, "all-off");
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
    assert_no_exiftool_problems(&et, &c, &m);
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
        ])
        .arg(&src)
        .status()
        .unwrap();
    assert!(st.success());
    let tiff = std::fs::read(&src).unwrap();
    let source = SourceMetadata::from_tiff(&tiff).unwrap();
    let exif = source.exif.as_ref().expect("Exif IFD");
    assert!(
        exif.get(0x9101).is_none() && exif.get(0xA000).is_none(),
        "tags not stripped"
    );
    let facts = OutputFacts {
        width: 24,
        height: 16,
        converted_to_srgb: false,
        grayscale: false,
    };
    let prepared = metadata::prepare(&source, &MetadataSettings::default(), &facts);
    let jpeg = metadata::inject(&tiny_jpeg(24, 16), &prepared, None).unwrap();
    let path = dir.join("lr-like-stripped.jpg");
    std::fs::write(&path, &jpeg).unwrap();
    let v = read_json(&et, &path, &["-validate", "-warning"]);
    assert_eq!(s(&v, "ExifTool:Validate"), "0 0 0", "{v:?}");
    let m = read_json(&et, &path, &[]);
    assert_eq!(s(&m, "ExifIFD:ComponentsConfiguration"), "1 2 3 0");
}
