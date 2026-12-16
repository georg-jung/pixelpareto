//! End-to-end pixel pipeline tests: decoding, precision, orientation,
//! encoder settings, malformed input.

mod common;

use common::{decode_f32, frame, psnr, to_unit};
use pixelpareto_core::decode::Samples;
use pixelpareto_core::settings::{Chroma, Effort, Measure, Progressive, Settings};
use pixelpareto_core::synth::{
    self, SynthImage, TiffCompression, TiffOptions, encode_tiff, encode_tiff_raw, gradient16,
    photo_like,
};
use pixelpareto_core::{Error, convert};

fn tiff(img: &SynthImage) -> Vec<u8> {
    encode_tiff(img, &TiffOptions::default()).unwrap()
}

fn settings(f: impl FnOnce(&mut Settings)) -> Settings {
    let mut s = Settings::default();
    f(&mut s);
    s
}

#[test]
fn converts_16bit_rgb_tiff_to_valid_jpeg() {
    let img = photo_like(640, 427, 1);
    let out = convert(&tiff(&img), &Settings::default()).unwrap();
    let (f, _) = frame(&out.jpeg);
    assert_eq!((f.width, f.height), (640, 427));
    assert_eq!(out.report.output.bytes, out.jpeg.len());
    assert_eq!(out.report.input.source.bits_per_sample, 16);
    assert_eq!(out.report.input.source.format, "TIFF");
    let (w, h, px) = decode_f32(&out.jpeg);
    assert_eq!((w, h), (640, 427));
    let p = psnr(&px, &to_unit(&img.samples));
    assert!(p > 38.0, "psnr {p}");
}

/// The core precision claim: 16-bit input reaches the encoder at full
/// precision, so smooth gradients come out closer to the 16-bit original
/// than when the same image is first rounded to 8 bits.
#[test]
fn sixteen_bit_precision_reaches_the_encoder() {
    let img = gradient16(512, 256);
    let img8 = img.to_8bit();
    let s = settings(|s| {
        s.quality = 98.0;
        s.chroma = Chroma::S444;
    });
    let j16 = convert(&tiff(&img), &s).unwrap().jpeg;
    let j8 = convert(&tiff(&img8), &s).unwrap().jpeg;
    assert_ne!(
        j16, j8,
        "16-bit and 8-bit inputs must not produce identical JPEGs"
    );
    let reference = to_unit(&img.samples);
    let p16 = psnr(&decode_f32(&j16).2, &reference);
    let p8 = psnr(&decode_f32(&j8).2, &reference);
    assert!(
        p16 > p8 + 1.0,
        "16-bit path {p16:.2} dB should beat 8-bit path {p8:.2} dB"
    );
}

/// Gamma-encoded samples must not be treated as linear: a mid-gray code
/// value must come out as the same code value, not as its sRGB encoding.
#[test]
fn gamma_encoded_values_are_preserved_not_reinterpreted() {
    for v in [0u16, 1000, 16384, 32768, 50000, 65535] {
        let img = SynthImage {
            width: 32,
            height: 32,
            channels: 3,
            samples: Samples::U16(vec![v; 32 * 32 * 3]),
        };
        let out = convert(&tiff(&img), &settings(|s| s.quality = 100.0)).unwrap();
        let (_, _, px) = decode_f32(&out.jpeg);
        let mean = px.iter().map(|&x| f64::from(x)).sum::<f64>() / px.len() as f64;
        let expected = f64::from(v) / 65535.0;
        assert!(
            (mean - expected).abs() < 1.5 / 255.0,
            "code {v}: got {mean}, expected {expected}"
        );
    }
}

#[test]
fn eight_bit_gray_and_odd_dimensions() {
    for (w, h) in [(1, 1), (7, 13), (17, 9), (8, 8), (16, 17), (33, 1)] {
        let base = photo_like(w, h, 3);
        for img in [
            base.clone(),
            base.to_8bit(),
            base.to_gray(),
            base.to_8bit().to_gray(),
        ] {
            let out = convert(&tiff(&img), &Settings::default()).unwrap();
            let (f, _) = frame(&out.jpeg);
            assert_eq!((u32::from(f.width), u32::from(f.height)), (w, h));
            assert_eq!(
                f.sampling.len(),
                usize::from(img.channels),
                "{w}x{h} channels"
            );
            let (dw, dh, _) = decode_f32(&out.jpeg);
            assert_eq!((dw, dh), (w, h));
        }
    }
}

#[test]
fn all_tiff_compressions_and_byte_orders_decode_identically() {
    let img = photo_like(97, 61, 9);
    let reference = convert(&encode_tiff_raw(&img, false, None), &Settings::default())
        .unwrap()
        .jpeg;
    let mut variants = vec![("raw-be", encode_tiff_raw(&img, true, None))];
    for (name, compression, predictor) in [
        ("none", TiffCompression::None, false),
        ("lzw", TiffCompression::Lzw, false),
        ("lzw-pred", TiffCompression::Lzw, true),
        ("zip", TiffCompression::Deflate, false),
        ("zip-pred", TiffCompression::Deflate, true),
        ("packbits", TiffCompression::PackBits, false),
    ] {
        let opts = TiffOptions {
            compression,
            predictor,
            ..Default::default()
        };
        variants.push((name, encode_tiff(&img, &opts).unwrap()));
    }
    for (name, bytes) in variants {
        let out = convert(&bytes, &Settings::default()).unwrap();
        // Same pixels in → byte-identical JPEG out.
        assert_eq!(out.jpeg, reference, "{name}");
    }
}

/// Markers placed in the upright corners must end up there after
/// orientation normalization, for all 8 orientations.
#[test]
fn orientation_is_normalized_for_all_eight_values() {
    // Upright 48×32 image: red top-left, green top-right, blue bottom-left, white bottom-right.
    let (uw, uh) = (48usize, 32usize);
    let mut upright = vec![0u16; uw * uh * 3];
    let corner = |x: usize, y: usize| -> [u16; 3] {
        match (x < uw / 2, y < uh / 2) {
            (true, true) => [65535, 0, 0],
            (false, true) => [0, 65535, 0],
            (true, false) => [0, 0, 65535],
            (false, false) => [65535, 65535, 65535],
        }
    };
    for y in 0..uh {
        for x in 0..uw {
            upright[(y * uw + x) * 3..][..3].copy_from_slice(&corner(x, y));
        }
    }
    for o in 1..=8u16 {
        // Build what a camera would store for orientation `o`: apply the
        // inverse transform (stored(sx, sy) = upright(T(sx, sy))).
        let swap = o >= 5;
        let (sw, sh) = if swap { (uh, uw) } else { (uw, uh) };
        let mut stored = vec![0u16; uw * uh * 3];
        for sy in 0..sh {
            for sx in 0..sw {
                // Position in the upright image of stored pixel (sx, sy).
                let (ux, uy) = match o {
                    1 => (sx, sy),
                    2 => (uw - 1 - sx, sy),
                    3 => (uw - 1 - sx, uh - 1 - sy),
                    4 => (sx, uh - 1 - sy),
                    5 => (sy, sx),
                    6 => (uw - 1 - sy, sx),
                    7 => (uw - 1 - sy, uh - 1 - sx),
                    8 => (sy, uh - 1 - sx),
                    _ => unreachable!(),
                };
                stored[(sy * sw + sx) * 3..][..3]
                    .copy_from_slice(&upright[(uy * uw + ux) * 3..][..3]);
            }
        }
        let img = SynthImage {
            width: sw as u32,
            height: sh as u32,
            channels: 3,
            samples: Samples::U16(stored),
        };
        let bytes = encode_tiff(
            &img,
            &TiffOptions {
                orientation: Some(o),
                ..Default::default()
            },
        )
        .unwrap();
        let out = convert(&bytes, &settings(|s| s.quality = 95.0)).unwrap();
        assert_eq!(out.report.input.orientation, o);
        let (w, h, px) = decode_f32(&out.jpeg);
        assert_eq!((w as usize, h as usize), (uw, uh), "orientation {o}");
        for (x, y) in [(4, 4), (uw - 5, 4), (4, uh - 5), (uw - 5, uh - 5)] {
            let p = &px[(y * uw + x) * 3..][..3];
            let want = corner(x, y).map(|v| f32::from(v) / 65535.0);
            for c in 0..3 {
                assert!(
                    (p[c] - want[c]).abs() < 0.1,
                    "orientation {o} at ({x},{y}): {p:?} vs {want:?}"
                );
            }
        }
    }
}

#[test]
fn every_encoder_setting_changes_the_output() {
    let img = photo_like(320, 240, 4);
    let input = tiff(&img);
    let base = Settings::default();
    let base_jpeg = convert(&input, &base).unwrap().jpeg;
    let variants: Vec<(&str, Settings)> = vec![
        ("quality (same chroma)", settings(|s| s.quality = 88.0)),
        ("chroma 420", settings(|s| s.chroma = Chroma::S420)),
        ("chroma 422", settings(|s| s.chroma = Chroma::S422)),
        (
            "progressive search",
            settings(|s| s.progressive = Progressive::Search),
        ),
        (
            "sequential",
            settings(|s| s.progressive = Progressive::Sequential),
        ),
        ("effort fast", settings(|s| s.effort = Effort::Fast)),
        ("no AQ", settings(|s| s.adaptive_quantization = false)),
    ];
    for (name, s) in variants {
        let j = convert(&input, &s).unwrap().jpeg;
        assert_ne!(j, base_jpeg, "setting '{name}' had no effect");
    }
}

#[test]
fn structural_settings_are_visible_in_the_bitstream() {
    let input = tiff(&photo_like(64, 64, 2));
    let sof = |s: Settings| frame(&convert(&input, &s).unwrap().jpeg).0;
    assert_eq!(
        sof(settings(|s| s.progressive = Progressive::Sequential)).sof,
        0xC0
    );
    assert_eq!(
        sof(settings(|s| s.progressive = Progressive::Standard)).sof,
        0xC2
    );
    assert_eq!(
        sof(settings(|s| s.chroma = Chroma::S444)).sampling,
        vec![(1, 1), (1, 1), (1, 1)]
    );
    assert_eq!(
        sof(settings(|s| s.chroma = Chroma::S422)).sampling,
        vec![(2, 1), (1, 1), (1, 1)]
    );
    assert_eq!(
        sof(settings(|s| s.chroma = Chroma::S420)).sampling,
        vec![(2, 2), (1, 1), (1, 1)]
    );
    // Auto: 4:4:4 at high quality, 4:2:0 below the threshold.
    let auto = |q: f32| {
        settings(|s| {
            s.chroma = Chroma::Auto;
            s.quality = q;
        })
    };
    assert_eq!(sof(auto(95.0)).sampling[0], (1, 1));
    assert_eq!(sof(auto(75.0)).sampling[0], (2, 2));
}

#[test]
fn file_size_falls_with_quality() {
    let input = tiff(&photo_like(256, 256, 8));
    let sizes: Vec<usize> = [98.0, 90.0, 80.0, 60.0]
        .iter()
        .map(|&q| {
            convert(
                &input,
                &settings(|s| {
                    s.quality = q;
                    s.chroma = Chroma::S444;
                }),
            )
            .unwrap()
            .jpeg
            .len()
        })
        .collect();
    assert!(sizes.windows(2).all(|w| w[0] > w[1]), "{sizes:?}");
}

#[test]
fn metrics_are_sane_and_ordered() {
    let input = tiff(&photo_like(256, 192, 6));
    let m = |q: f32| {
        convert(
            &input,
            &settings(|s| {
                s.quality = q;
                s.measure = Measure::Full;
            }),
        )
        .unwrap()
        .report
        .metrics
        .unwrap()
    };
    let (hi, lo) = (m(97.0), m(50.0));
    assert!(hi.ssimulacra2 > 80.0 && hi.ssimulacra2 <= 100.0, "{hi:?}");
    assert!(lo.ssimulacra2 < hi.ssimulacra2 - 10.0, "{lo:?} vs {hi:?}");
    assert!(hi.psnr > lo.psnr);
    assert!(
        convert(&input, &Settings::default())
            .unwrap()
            .report
            .metrics
            .is_none()
    );
}

#[test]
fn malformed_inputs_fail_cleanly() {
    let good = tiff(&photo_like(64, 48, 1));
    // Truncations at many points must error, never panic.
    for cut in [0, 2, 4, 8, 16, 64, 200, good.len() / 2, good.len() - 1] {
        let r = convert(&good[..cut], &Settings::default());
        assert!(r.is_err(), "truncated at {cut} unexpectedly succeeded");
    }
    // Flipped bytes in the header/IFD area.
    for i in 0..good.len().min(400) {
        let mut bad = good.clone();
        bad[i] ^= 0xA5;
        let _ = convert(&bad, &Settings::default());
    }
    assert!(matches!(
        convert(b"not an image", &Settings::default()),
        Err(Error::UnsupportedFormat(_))
    ));
}

#[test]
fn absurd_dimensions_are_rejected_before_allocation() {
    // A valid-looking header claiming 60000×60000 16-bit RGB (21 GB).
    let img = SynthImage {
        width: 1,
        height: 1,
        channels: 3,
        samples: Samples::U16(vec![0; 3]),
    };
    let mut bytes = encode_tiff_raw(&img, false, None);
    // Patch ImageWidth/ImageLength values (first two entries after the count).
    let ifd = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    bytes[ifd + 2 + 8..ifd + 2 + 12].copy_from_slice(&60000u32.to_le_bytes());
    bytes[ifd + 14 + 8..ifd + 14 + 12].copy_from_slice(&60000u32.to_le_bytes());
    let e = convert(&bytes, &Settings::default()).expect_err("must fail");
    assert_eq!(e.code(), "too-large", "{e}");
}

/// 16-bit half-float RGB samples (darktable's "16 bit, floating point"):
/// the `tiff` crate has no such color type to write.
struct Rgb16Half;
impl tiff::encoder::colortype::ColorType for Rgb16Half {
    type Inner = u16;
    const TIFF_VALUE: tiff::tags::PhotometricInterpretation =
        tiff::tags::PhotometricInterpretation::RGB;
    const BITS_PER_SAMPLE: &'static [u16] = &[16, 16, 16];
    const SAMPLE_FORMAT: &'static [tiff::tags::SampleFormat] =
        &[tiff::tags::SampleFormat::IEEEFP; 3];
    fn horizontal_predict(_: &[u16], _: &mut Vec<u16>) {
        unreachable!("written without the horizontal predictor")
    }
}

/// A Deflate float TIFF, optionally tagged with the floating-point
/// predictor (3) as darktable writes it. The pixel data is not actually
/// predicted (the `tiff` crate cannot write that); the decoder must reject
/// the file from its tags before reading pixels.
fn float_tiff<C: tiff::encoder::colortype::ColorType>(
    data: &[C::Inner],
    float_predictor: bool,
) -> Vec<u8>
where
    [C::Inner]: tiff::encoder::TiffValue,
{
    use tiff::encoder::{Compression, TiffEncoder};
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut enc = TiffEncoder::new(&mut buf)
            .unwrap()
            .with_compression(Compression::Deflate(Default::default()));
        let mut im = enc.new_image::<C>(2, 2).unwrap();
        if float_predictor {
            im.encoder()
                .write_tag(tiff::tags::Tag::Predictor, 3u16)
                .unwrap();
        }
        im.write_data(data).unwrap();
    }
    buf.into_inner()
}

#[test]
fn unsupported_variants_explain_themselves() {
    // Floating-point TIFFs: 32-bit (HDR exports) and 16-bit half float,
    // with and without the floating-point predictor.
    use tiff::encoder::colortype::RGB32Float;
    for (name, file) in [
        ("f32", float_tiff::<RGB32Float>(&[0.5f32; 12], false)),
        (
            "f32 predictor 3",
            float_tiff::<RGB32Float>(&[0.5f32; 12], true),
        ),
        ("f16", float_tiff::<Rgb16Half>(&[0x3800u16; 12], false)),
        (
            "f16 predictor 3",
            float_tiff::<Rgb16Half>(&[0x3800u16; 12], true),
        ),
    ] {
        let e = convert(&file, &Settings::default()).err().unwrap();
        assert_eq!(e.code(), "unsupported-tiff", "{name}: {e}");
        let msg = e.to_string();
        assert!(
            msg.contains("16- or 32-bit float") && msg.contains("16-bit unsigned integer"),
            "{name}: {msg}"
        );
    }
    // Signed integer samples.
    let mut buf = std::io::Cursor::new(Vec::new());
    tiff::encoder::TiffEncoder::new(&mut buf)
        .unwrap()
        .write_image::<tiff::encoder::colortype::GrayI8>(2, 2, &[0i8; 4])
        .unwrap();
    let e = convert(&buf.into_inner(), &Settings::default())
        .err()
        .unwrap();
    assert_eq!(e.code(), "unsupported-tiff");
    assert!(e.to_string().contains("signed integer"), "{e}");
    // CMYK TIFF.
    let mut buf = std::io::Cursor::new(Vec::new());
    tiff::encoder::TiffEncoder::new(&mut buf)
        .unwrap()
        .write_image::<tiff::encoder::colortype::CMYK8>(2, 2, &[0u8; 16])
        .unwrap();
    let e = convert(&buf.into_inner(), &Settings::default())
        .err()
        .unwrap();
    assert_eq!(e.code(), "unsupported-color");
    assert!(e.to_string().contains("RGB"), "{e}");
}

#[test]
fn png_inputs_work() {
    let img = synth::photo_like(50, 30, 2);
    let mut png_bytes = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut png_bytes, 50, 30);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Sixteen);
        let mut w = enc.write_header().unwrap();
        let Samples::U16(v) = &img.samples else {
            unreachable!()
        };
        let be: Vec<u8> = v.iter().flat_map(|s| s.to_be_bytes()).collect();
        w.write_image_data(&be).unwrap();
    }
    let out = convert(&png_bytes, &Settings::default()).unwrap();
    assert_eq!(out.report.input.source.format, "PNG");
    let tiff_out = convert(&tiff(&img), &Settings::default()).unwrap();
    assert_eq!(
        out.jpeg, tiff_out.jpeg,
        "same pixels via PNG and TIFF must encode identically"
    );
}

#[test]
fn target_quality_mode_reaches_the_target_and_reports_it() {
    let input = tiff(&photo_like(200, 150, 12));
    let s = settings(|s| s.target_ssimulacra2 = Some(80.0));
    let out = convert(&input, &s).unwrap();
    let t = out.report.target.as_ref().expect("target report");
    let m = out.report.metrics.expect("metrics come from the search");
    assert_eq!(t.reached, m.ssimulacra2 >= 80.0);
    assert!(t.reached, "{t:?}");
    assert_eq!(out.report.output.encode.quality, t.chosen_quality);
    // Chroma fixed to 4:4:4 for high targets.
    assert_eq!(frame(&out.jpeg).0.sampling[0], (1, 1));
    // Invalid targets are rejected up front.
    assert!(convert(&input, &settings(|s| s.target_ssimulacra2 = Some(5.0))).is_err());
}
