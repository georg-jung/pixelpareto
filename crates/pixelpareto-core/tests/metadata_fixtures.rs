//! Fixture-based metadata checks that need no external tools: the
//! exiftool-made TIFFs are parsed, filtered and the resulting Exif block is
//! validated with kamadak-exif (an independent parser).

use pixelpareto_core::metadata::{self, OutputFacts, SourceMetadata, jpeg_segments};
use pixelpareto_core::settings::MetadataSettings;

fn fixture(name: &str) -> SourceMetadata {
    let path = format!(
        "{}/tests/fixtures/metadata/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    let bytes = std::fs::read(path).unwrap();
    let m = SourceMetadata::from_tiff(&bytes).unwrap();
    assert!(m.warnings.is_empty(), "{:?}", m.warnings);
    m
}

#[test]
fn fixtures_parse_completely() {
    for (name, orientation) in [("lr-le.tif", 1), ("lr-be-rot6.tif", 6)] {
        let m = fixture(name);
        assert_eq!(m.orientation(), orientation);
        assert!(m.exif.is_some() && m.gps.is_some() && m.interop.is_some());
        assert!(m.xmp.is_some() && m.iptc.is_some() && m.icc.is_some());
    }
    let bare = fixture("bare-le.tif");
    assert!(bare.exif.is_none() && bare.xmp.is_none() && bare.iptc.is_none());
}

#[test]
fn exif_blocks_are_valid_for_an_independent_parser() {
    use exif::{In, Tag};
    let settings = MetadataSettings {
        location: true,
        serial_numbers: true,
        ..Default::default()
    };
    for name in ["lr-le.tif", "lr-be-rot6.tif"] {
        let m = fixture(name);
        let facts = OutputFacts {
            width: 1200,
            height: 800,
            color_space: if name == "lr-le.tif" {
                metadata::OutputColorSpace::Other
            } else {
                metadata::OutputColorSpace::AdobeRgb
            },
            axes_swapped: m.orientation() >= 5,
            grayscale: false,
        };
        let p = metadata::prepare(&m, &settings, &facts);
        let tiff = p.exif.clone().unwrap();
        let e = exif::Reader::new().read_raw(tiff).unwrap();
        let get = |t| {
            e.get_field(t, In::PRIMARY)
                .unwrap()
                .display_value()
                .to_string()
        };
        assert_eq!(get(Tag::Model), "\"Fictional Optics FX-1\"");
        assert_eq!(get(Tag::DateTimeOriginal), "2024-06-01 18:22:05");
        assert_eq!(get(Tag::OffsetTimeOriginal), "\"+02:00\"");
        assert_eq!(get(Tag::ExposureTime), "1/250");
        assert_eq!(get(Tag::PixelXDimension), "1200");
        assert_eq!(get(Tag::Orientation), "row 0 at top and column 0 at left");
        assert_eq!(get(Tag::BodySerialNumber), "\"FX1-000042\"");
        assert!(e.get_field(Tag::GPSLatitude, In::PRIMARY).is_some());
        assert!(e.get_field(Tag::StripOffsets, In::PRIMARY).is_none());
        assert!(e.get_field(Tag::BitsPerSample, In::PRIMARY).is_none());

        // Round trip through our own reader as well.
        let back = SourceMetadata::from_exif_block(p.exif.as_ref().unwrap()).unwrap();
        assert_eq!(back.orientation(), 1);
        assert_eq!(back.byte_order, Some(metadata::ByteOrder::LittleEndian));

        // And through a JPEG.
        let jpeg = metadata::inject(
            &[0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x02, 0xFF, 0xD9],
            &p,
            m.icc.as_deref(),
        )
        .unwrap();
        let e = exif::Reader::new()
            .read_from_container(&mut std::io::Cursor::new(&jpeg))
            .unwrap();
        assert!(e.get_field(Tag::LensModel, In::PRIMARY).is_some());
        assert_eq!(jpeg_segments::extract_icc(&jpeg).unwrap(), m.icc);
    }
}

#[test]
fn xmp_and_iptc_follow_the_switches() {
    let m = fixture("lr-be-rot6.tif");
    let facts = OutputFacts {
        width: 800,
        height: 1200,
        color_space: metadata::OutputColorSpace::AdobeRgb,
        axes_swapped: true,
        grayscale: false,
    };
    let p = metadata::prepare(&m, &MetadataSettings::default(), &facts);
    let xmp = String::from_utf8(p.xmp.unwrap()).unwrap();
    assert!(xmp.starts_with("<?xpacket begin=\"\u{FEFF}\""));
    assert!(xmp.ends_with("<?xpacket end=\"w\"?>"));
    for gone in [
        "GPSLatitude",
        "photoshop:City",
        "Iptc4xmpCore:Location",
        "aux:SerialNumber",
        "crs:Exposure2012",
        "xmpMM:History",
        "xmpMM:DerivedFrom",
        "tiff:ImageWidth",
        "exif:PixelXDimension",
    ] {
        assert!(!xmp.contains(gone), "{gone}");
    }
    assert!(xmp.contains("<tiff:Orientation>1</tiff:Orientation>"));
    assert!(xmp.contains("Lighthouse at dusk"));
    let iptc = p.iptc.unwrap();
    assert!(iptc.windows(8).any(|w| w == b"lighthou"));
    assert!(!iptc.windows(11).any(|w| w == b"Exampletown"));
}
