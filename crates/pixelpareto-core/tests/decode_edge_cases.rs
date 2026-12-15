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
fn eight_bit_tiff_gray_profile_mismatch_is_reported() {
    // A gray image carrying an RGB profile: profile ignored with a warning.
    let img: SynthImage = photo_like(8, 8, 1).to_8bit().to_gray();
    let tiff = encode_tiff(
        &img,
        &TiffOptions {
            icc: Some(pixelpareto_core::color::compact::SRGB.to_vec()),
            ..Default::default()
        },
    )
    .unwrap();
    let out = pixelpareto_core::convert(&tiff, &Settings::default()).unwrap();
    assert!(
        out.report
            .warnings
            .iter()
            .any(|w| w.contains("ICC profile")),
        "{:?}",
        out.report.warnings
    );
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
