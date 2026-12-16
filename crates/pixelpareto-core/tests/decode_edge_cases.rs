//! Decoder edge cases: PNG color declarations, palette/alpha/gray PNGs,
//! WhiteIsZero and alpha TIFFs.

use pixelpareto_core::Settings;
use pixelpareto_core::decode::{Samples, decode};
use pixelpareto_core::synth::{SynthImage, TiffOptions, encode_tiff, photo_like};

fn png(
    w: u32,
    h: u32,
    color: png::ColorType,
    depth: png::BitDepth,
    data: &[u8],
    f: impl FnOnce(&mut png::Encoder<'_, &mut Vec<u8>>),
) -> Vec<u8> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(color);
        enc.set_depth(depth);
        f(&mut enc);
        let mut wr = enc.write_header().unwrap();
        wr.write_image_data(data).unwrap();
    }
    out
}

#[test]
fn png_gray_alpha_palette_and_8bit() {
    // 8-bit gray
    let d = decode(&png(
        3,
        1,
        png::ColorType::Grayscale,
        png::BitDepth::Eight,
        &[0, 128, 255],
        |_| {},
    ))
    .unwrap();
    assert_eq!(
        (d.channels, d.samples.clone()),
        (1, Samples::U8(vec![0, 128, 255]))
    );
    // 16-bit gray keeps 16 bits
    let d = decode(&png(
        1,
        1,
        png::ColorType::Grayscale,
        png::BitDepth::Sixteen,
        &[0x12, 0x34],
        |_| {},
    ))
    .unwrap();
    assert_eq!(d.samples, Samples::U16(vec![0x1234]));
    // RGBA with transparency is flattened onto white and reported
    let d = decode(&png(
        1,
        1,
        png::ColorType::Rgba,
        png::BitDepth::Eight,
        &[0, 0, 0, 0],
        |_| {},
    ))
    .unwrap();
    assert_eq!(d.samples, Samples::U8(vec![255, 255, 255]));
    assert!(d.info.alpha_flattened && !d.info.warnings.is_empty());
    // Gray + alpha, opaque: alpha dropped losslessly
    let d = decode(&png(
        1,
        1,
        png::ColorType::GrayscaleAlpha,
        png::BitDepth::Eight,
        &[77, 255],
        |_| {},
    ))
    .unwrap();
    assert_eq!(
        (d.channels, d.samples.clone(), d.info.alpha_flattened),
        (1, Samples::U8(vec![77]), false)
    );
    // Palette is expanded to RGB
    let d = decode(&png(
        2,
        1,
        png::ColorType::Indexed,
        png::BitDepth::Eight,
        &[0, 1],
        |e| {
            e.set_palette(vec![10, 20, 30, 40, 50, 60]);
        },
    ))
    .unwrap();
    assert_eq!(
        (d.channels, d.samples),
        (3, Samples::U8(vec![10, 20, 30, 40, 50, 60]))
    );
}

#[test]
fn png_color_declarations() {
    let rgb = [1u8, 2, 3];
    // sRGB-like gamma is accepted.
    assert!(
        decode(&png(
            1,
            1,
            png::ColorType::Rgb,
            png::BitDepth::Eight,
            &rgb,
            |e| {
                e.set_source_gamma(png::ScaledFloat::new(0.45455));
            }
        ))
        .is_ok()
    );
    // A linear (gamma 1.0) PNG without profile is rejected, not misread.
    let e = decode(&png(
        1,
        1,
        png::ColorType::Rgb,
        png::BitDepth::Eight,
        &rgb,
        |e| {
            e.set_source_gamma(png::ScaledFloat::new(1.0));
        },
    ))
    .unwrap_err();
    assert_eq!(e.code(), "unsupported-color");
    // An embedded ICC profile is carried through to the color stage.
    let mut out = Vec::new();
    {
        let mut info = png::Info::with_size(1, 1);
        info.color_type = png::ColorType::Rgb;
        info.bit_depth = png::BitDepth::Eight;
        info.icc_profile = Some(std::borrow::Cow::Borrowed(
            pixelpareto_core::color::compact::ADOBE_RGB,
        ));
        let enc = png::Encoder::with_info(&mut out, info).unwrap();
        enc.write_header().unwrap().write_image_data(&rgb).unwrap();
    }
    let d = decode(&out).unwrap();
    assert_eq!(
        d.metadata.icc.as_deref(),
        Some(pixelpareto_core::color::compact::ADOBE_RGB)
    );
}

#[test]
fn tiff_with_alpha_and_profile_converts() {
    // 16-bit RGBA TIFF with a Display P3 profile, partially transparent.
    let img = photo_like(16, 8, 3);
    let Samples::U16(v) = &img.samples else {
        unreachable!()
    };
    let rgba: Vec<u16> = v
        .chunks(3)
        .flat_map(|p| [p[0], p[1], p[2], 30000])
        .collect();
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut enc = tiff::encoder::TiffEncoder::new(&mut buf).unwrap();
        let mut im = enc
            .new_image::<tiff::encoder::colortype::RGBA16>(16, 8)
            .unwrap();
        im.encoder()
            .write_tag(
                tiff::tags::Tag::IccProfile,
                pixelpareto_core::color::compact::DISPLAY_P3,
            )
            .unwrap();
        // Unassociated alpha (the tiff crate's RGBA writer omits this tag,
        // which per the TIFF spec means "unspecified data", not alpha).
        im.encoder()
            .write_tag(tiff::tags::Tag::ExtraSamples, 2u16)
            .unwrap();
        im.write_data(&rgba).unwrap();
    }
    let out = pixelpareto_core::convert(&buf.into_inner(), &Settings::default()).unwrap();
    assert!(out.report.input.source.alpha_flattened);
    assert_eq!(out.report.color.output, "Display P3");
    assert_eq!(
        out.report.color.embedded_profile.as_deref(),
        Some("Display P3 (compact)")
    );
}

#[test]
fn gray_tiff_with_rgb_profile_is_reported() {
    // A gray image carrying an RGB profile (darktable's "B&W as grayscale"
    // keeps the RGB output profile): profile ignored with a warning.
    let gray = photo_like(8, 8, 1).to_gray();
    for img in [gray.to_8bit(), gray] {
        let tiff = encode_tiff(
            &img,
            &TiffOptions {
                icc: Some(pixelpareto_core::color::compact::ADOBE_RGB.to_vec()),
                ..Default::default()
            },
        )
        .unwrap();
        let out = pixelpareto_core::convert(&tiff, &Settings::default()).unwrap();
        assert_eq!(
            out.report.warnings,
            [
                "the embedded ICC profile is for RGB data but the image is grayscale, so the profile was ignored; the image is treated as gray with the sRGB curve"
            ],
            "{}-bit",
            img.samples.bits()
        );
        assert_eq!(out.report.color.output, "Gray (sRGB curve)");
        assert_eq!(
            out.report.color.source,
            "unusable profile (treated as gray with the sRGB curve)"
        );
    }
}

#[test]
fn linear_profile_is_kept_with_a_warning_unless_converted() {
    // darktable can export with "linear Rec2020 RGB": the profile is valid
    // and embedded as is, but 8-bit linear code values band in the shadows.
    let mut p = moxcms::ColorProfile::new_bt2020();
    p.cicp = None; // moxcms adds an SDR cicp tag, which would decide over the curves.
    let linear = moxcms::ToneReprCurve::Lut(vec![256]); // gamma 1.0
    p.red_trc = Some(linear.clone());
    p.green_trc = Some(linear.clone());
    p.blue_trc = Some(linear);
    let icc = p.encode().unwrap();
    let tiff = encode_tiff(
        &photo_like(16, 8, 2),
        &TiffOptions {
            icc: Some(icc.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let out = pixelpareto_core::convert(&tiff, &Settings::default()).unwrap();
    assert!(
        out.report
            .warnings
            .iter()
            .any(|w| w.contains("linear tone curve") && w.contains("Convert to sRGB")),
        "{:?}",
        out.report.warnings
    );
    assert_eq!(
        out.report.color.embedded_profile.as_deref(),
        Some("original profile")
    );
    let embedded = pixelpareto_core::metadata::jpeg_segments::extract_icc(&out.jpeg).unwrap();
    assert_eq!(embedded.as_deref(), Some(&icc[..]));

    let convert = Settings {
        color: pixelpareto_core::settings::ColorHandling::ConvertToSrgb,
        ..Default::default()
    };
    let out = pixelpareto_core::convert(&tiff, &convert).unwrap();
    assert!(out.report.color.converted_to_srgb);
    assert!(out.report.warnings.is_empty(), "{:?}", out.report.warnings);

    // darktable's default TIFF is 8-bit: banded already, so warned either
    // way; a 16-bit export is suggested only where it would help.
    let tiff8 = encode_tiff(
        &photo_like(16, 8, 2).to_8bit(),
        &TiffOptions {
            icc: Some(icc),
            ..Default::default()
        },
    )
    .unwrap();
    for (settings, export_16) in [(Settings::default(), false), (convert, true)] {
        let out = pixelpareto_core::convert(&tiff8, &settings).unwrap();
        let w = out.report.warnings.join("\n");
        assert!(w.contains("8-bit linear data"), "{w}");
        assert!(!w.contains("Convert to sRGB"), "{w}");
        assert_eq!(w.contains("export 16-bit"), export_16, "{w}");
    }
}

#[test]
fn png_non_srgb_chromaticities_without_profile_are_rejected() {
    let f = |v: f32| png::ScaledFloat::new(v);
    let wide = png::SourceChromaticities {
        white: (f(0.3127), f(0.3290)),
        red: (f(0.708), f(0.292)),
        green: (f(0.170), f(0.797)),
        blue: (f(0.131), f(0.046)),
    };
    let e = decode(&png(
        1,
        1,
        png::ColorType::Rgb,
        png::BitDepth::Eight,
        &[1, 2, 3],
        |e| {
            e.set_source_chromaticities(wide);
        },
    ))
    .unwrap_err();
    assert_eq!(e.code(), "unsupported-color");
}

use pixelpareto_core::synth::{RawTiff, encode_tiff_raw_with};

fn raw(samples: Samples, w: u32, h: u32, channels: u8, o: RawTiff) -> Vec<u8> {
    encode_tiff_raw_with(
        &SynthImage {
            width: w,
            height: h,
            channels,
            samples,
        },
        &o,
    )
}

#[test]
fn white_is_zero_is_not_inverted_twice() {
    // Review finding: all-zero WhiteIsZero samples must decode to white.
    for samples in [Samples::U8(vec![0; 16]), Samples::U16(vec![0; 16])] {
        for be in [false, true] {
            let t = raw(
                samples.clone(),
                4,
                4,
                1,
                RawTiff {
                    big_endian: be,
                    photometric: Some(0),
                    ..Default::default()
                },
            );
            let d = decode(&t).unwrap();
            let white = match d.samples {
                Samples::U8(v) => v.iter().all(|&s| s == 255),
                Samples::U16(v) => v.iter().all(|&s| s == 65535),
            };
            assert!(white, "WhiteIsZero zeros must be white (be={be})");
        }
    }
    // A ramp equals the inverted BlackIsZero ramp.
    let ramp: Vec<u16> = (0..16).map(|i| i * 4000).collect();
    let wiz = decode(&raw(
        Samples::U16(ramp.clone()),
        4,
        4,
        1,
        RawTiff {
            photometric: Some(0),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!(
        wiz.samples,
        Samples::U16(ramp.iter().map(|v| 65535 - v).collect())
    );
}

#[test]
fn gray_with_alpha_and_rgb_with_unspecified_extra_channel() {
    // Gray + unassociated alpha (ExtraSamples = 2): flattened onto white.
    let d = decode(&raw(
        Samples::U8(vec![0, 0, 100, 255]),
        2,
        1,
        2,
        RawTiff {
            extra_samples: Some(2),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!(
        (d.channels, d.samples.clone()),
        (1, Samples::U8(vec![255, 100]))
    );
    assert!(d.info.alpha_flattened);
    // RGB + a fourth sample without ExtraSamples meaning: dropped, not composited.
    let d = decode(&raw(
        Samples::U8(vec![0, 0, 0, 0, 10, 20, 30, 7]),
        2,
        1,
        4,
        RawTiff::default(),
    ))
    .unwrap();
    assert_eq!(d.samples, Samples::U8(vec![0, 0, 0, 10, 20, 30]));
    assert!(!d.info.alpha_flattened);
    let d = decode(&raw(
        Samples::U8(vec![0, 0, 0, 0]),
        1,
        1,
        4,
        RawTiff {
            extra_samples: Some(0),
            ..Default::default()
        },
    ))
    .unwrap();
    assert_eq!(d.samples, Samples::U8(vec![0, 0, 0]));
}

#[test]
fn orientation_and_profile_survive_unparseable_metadata() {
    // Review finding: a metadata-parser budget failure (here: > 4096 IFD
    // entries) must not drop the color profile or the orientation.
    let img = photo_like(8, 4, 2);
    let mut opts = TiffOptions {
        icc: Some(pixelpareto_core::color::compact::DISPLAY_P3.to_vec()),
        orientation: Some(6),
        ..Default::default()
    };
    opts.xmp = None;
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut enc = tiff::encoder::TiffEncoder::new(&mut buf).unwrap();
        let mut im = enc
            .new_image::<tiff::encoder::colortype::RGB16>(8, 4)
            .unwrap();
        im.encoder()
            .write_tag(tiff::tags::Tag::IccProfile, opts.icc.as_deref().unwrap())
            .unwrap();
        im.encoder()
            .write_tag(tiff::tags::Tag::Orientation, 6u16)
            .unwrap();
        for t in 0..4100u16 {
            im.encoder()
                .write_tag(tiff::tags::Tag::Unknown(50000 + t), 1u16)
                .unwrap();
        }
        let Samples::U16(v) = &img.samples else {
            unreachable!()
        };
        im.write_data(v).unwrap();
    }
    let out = pixelpareto_core::convert(&buf.into_inner(), &Settings::default()).unwrap();
    assert_eq!(out.report.color.output, "Display P3");
    assert_eq!(out.report.input.orientation, 6);
    assert_eq!((out.report.output.width, out.report.output.height), (4, 8));
}

#[test]
fn dimensions_above_65500_are_rejected() {
    let img = SynthImage {
        width: 65_501,
        height: 1,
        channels: 1,
        samples: Samples::U8(vec![0; 65_501]),
    };
    let e = pixelpareto_core::convert(
        &encode_tiff(&img, &TiffOptions::default()).unwrap(),
        &Settings::default(),
    )
    .unwrap_err();
    assert_eq!(e.code(), "too-large");
    let ok = SynthImage {
        width: 65_500,
        height: 1,
        channels: 1,
        samples: Samples::U8(vec![0; 65_500]),
    };
    assert!(
        pixelpareto_core::convert(
            &encode_tiff(&ok, &TiffOptions::default()).unwrap(),
            &Settings::default()
        )
        .is_ok()
    );
}

#[test]
fn compressed_xmp_bomb_is_bounded() {
    // Review finding: a tiny compressed iTXt expanding to 17 MiB.
    // Built by hand: a zlib-compressed iTXt chunk spliced in after IHDR.
    use std::io::Write;
    let base = png(
        1,
        1,
        png::ColorType::Rgb,
        png::BitDepth::Eight,
        &[1, 2, 3],
        |_| {},
    );
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
    z.write_all(&vec![b' '; 17 << 20]).unwrap();
    let compressed = z.finish().unwrap();
    let mut data = b"XML:com.adobe.xmp\0\x01\x00\0\0".to_vec();
    data.extend(&compressed);
    let mut chunk = (data.len() as u32).to_be_bytes().to_vec();
    chunk.extend(b"iTXt");
    chunk.extend(&data);
    let mut crc = crc32fast::Hasher::new();
    crc.update(b"iTXt");
    crc.update(&data);
    chunk.extend(crc.finalize().to_be_bytes());
    let ihdr_end = 8 + 4 + 4 + 13 + 4;
    let mut out = base[..ihdr_end].to_vec();
    out.extend(chunk);
    out.extend(&base[ihdr_end..]);
    assert!(
        out.len() < 200_000,
        "fixture should be small: {}",
        out.len()
    );
    let d = decode(&out).unwrap();
    assert!(d.metadata.xmp.is_none());
    assert!(
        d.info.warnings.iter().any(|w| w.contains("XMP")),
        "{:?}",
        d.info.warnings
    );
}

fn zip_tiff(img: &SynthImage, predictor: bool) -> Vec<u8> {
    encode_tiff(
        img,
        &TiffOptions {
            compression: pixelpareto_core::synth::TiffCompression::Deflate,
            predictor,
            ..TiffOptions::default()
        },
    )
    .unwrap()
}

/// The ZIP fast path must agree with the tiff crate's own decoder.
#[test]
fn zip_fast_path_matches_the_tiff_crate() {
    let rgb = photo_like(97, 61, 5);
    for img in [
        rgb.clone(),
        rgb.to_8bit(),
        rgb.to_gray(),
        rgb.to_gray().to_8bit(),
    ] {
        for predictor in [false, true] {
            let bytes = zip_tiff(&img, predictor);
            let ours = decode(&bytes).unwrap().samples;
            let theirs = tiff::decoder::Decoder::new(std::io::Cursor::new(&bytes))
                .unwrap()
                .read_image()
                .unwrap();
            let theirs = match theirs {
                tiff::decoder::DecodingResult::U8(v) => Samples::U8(v),
                tiff::decoder::DecodingResult::U16(v) => Samples::U16(v),
                _ => unreachable!(),
            };
            assert!(ours == theirs, "predictor {predictor}, {:?}", img.channels);
            assert!(ours == img.samples);
        }
    }
}

/// Damaged ZIP strips (anywhere in the file, not just the header) and
/// truncations must fail cleanly or decode, never panic.
#[test]
fn damaged_zip_tiffs_never_panic() {
    let good = zip_tiff(&photo_like(64, 48, 3), true);
    for cut in (0..good.len()).step_by(97) {
        assert!(decode(&good[..cut]).is_err(), "truncated at {cut}");
    }
    let mut failures = 0;
    for i in (0..good.len()).step_by(3) {
        let mut bad = good.clone();
        bad[i] ^= 0x5A;
        failures += usize::from(decode(&bad).is_err());
    }
    // Flipped bits in compressed data are caught by inflate or Adler-32.
    assert!(failures > good.len() / 3 / 2, "{failures} failures");
}

/// RGB + alpha + one more extra sample (SamplesPerPixel 5, ExtraSamples
/// [2, 0], as Photoshop can save): the tiff crate reports RGBA, but the
/// pixel stride is 5. Must not take the ZIP fast path with stride 4.
#[test]
fn zip_with_more_extra_samples_than_reported_decodes_correctly() {
    use tiff::encoder::{Compression, DeflateLevel, TiffEncoder, colortype::RGB16};
    use tiff::tags::ExtraSamples;
    let (w, h) = (4u32, 2u32);
    let mut px = Vec::new();
    let mut rgb = Vec::new();
    for i in 0..(w * h) as u16 {
        let p = [1000 + i * 7, 20000 + i * 3, 40000 - i * 11, 65535, 1234 + i];
        px.extend(p);
        rgb.extend(&p[..3]);
    }
    let mut f = std::io::Cursor::new(Vec::new());
    let mut enc = TiffEncoder::new(&mut f)
        .unwrap()
        .with_compression(Compression::Deflate(DeflateLevel::Balanced));
    let mut image = enc.new_image::<RGB16>(w, h).unwrap();
    image
        .extra_samples(&[ExtraSamples::UnassociatedAlpha, ExtraSamples::Unspecified])
        .unwrap();
    image.write_data(&px).unwrap();

    let d = decode(f.get_ref()).unwrap();
    assert_eq!(d.channels, 3);
    assert!(d.samples == Samples::U16(rgb));
}

/// Set a single inline LONG/SHORT value in IFD0 of a little-endian TIFF.
fn patch_tag(f: &mut [u8], tag: u16, value: u32) {
    let ifd = u32::from_le_bytes(f[4..8].try_into().unwrap()) as usize;
    let n = u16::from_le_bytes(f[ifd..ifd + 2].try_into().unwrap()) as usize;
    let e = (0..n)
        .map(|i| ifd + 2 + 12 * i)
        .find(|&e| u16::from_le_bytes(f[e..e + 2].try_into().unwrap()) == tag)
        .unwrap();
    assert_eq!(u16::from_le_bytes(f[e + 2..e + 4].try_into().unwrap()), 4);
    f[e + 8..e + 12].copy_from_slice(&value.to_le_bytes());
}

/// Streams the fast path does not take (fdeflate rejects them, or the strip
/// byte count is wrong) fall back to the tiff crate, which decodes them.
#[test]
fn zip_streams_the_fast_path_rejects_fall_back_to_the_tiff_crate() {
    let img = photo_like(1, 1, 1).to_gray().to_8bit();
    let good = zip_tiff(&img, false);
    // StripByteCounts 0 (Lightroom never writes this; the tiff crate reads on).
    let mut zero = good.clone();
    patch_tag(&mut zero, 279, 0);
    assert!(decode(&zero).unwrap().samples == img.samples);
    // A valid stream fdeflate 0.3.7 rejects: an empty dynamic block (only
    // end-of-block), then a stored block with the pixel.
    let stream = [
        0x78, 0x01, 0x04, 0xc0, 0x81, 0x00, 0x00, 0x00, 0x00, 0x00, 0x90, 0xff, 0x6b, 0x04, 0x01,
        0x00, 0xfe, 0xff, 0x2a, 0x00, 0x2b, 0x00, 0x2b,
    ];
    let mut odd = good.clone();
    let end = odd.len() as u32;
    patch_tag(&mut odd, 273, end);
    patch_tag(&mut odd, 279, stream.len() as u32);
    odd.extend(stream);
    assert_eq!(decode(&odd).unwrap().samples, Samples::U8(vec![42]));
}
