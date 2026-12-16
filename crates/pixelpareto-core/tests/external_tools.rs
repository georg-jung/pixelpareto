//! Cross-implementation validation with independent tools:
//! - libtiff `tiffcp` writes the TIFF variants (as Adobe/Lightroom-style
//!   writers do), so decoding is not a round trip through one library;
//! - libjpeg-turbo `djpeg` decodes our JPEGs independently of zenjpeg.
//!
//! Tests skip when a tool is missing, unless PIXELPARETO_REQUIRE_TOOLS=1 (CI).

mod common;

use std::process::Command;

use common::{psnr, read_pnm, require_tool, temp_dir, to_unit};
use pixelpareto_core::convert;
use pixelpareto_core::decode::decode;
use pixelpareto_core::settings::{Chroma, Progressive, Settings};
use pixelpareto_core::synth::{encode_tiff_raw, photo_like};

#[test]
fn libtiff_variants_decode_to_identical_pixels() {
    let Some(tiffcp) = require_tool("tiffcp") else {
        return;
    };
    let dir = temp_dir("tiffcp");
    for (bits_label, img) in [
        ("16", photo_like(203, 117, 11)),
        ("8", photo_like(203, 117, 11).to_8bit()),
    ] {
        let src = dir.join(format!("src{bits_label}.tif"));
        std::fs::write(&src, encode_tiff_raw(&img, false, None)).unwrap();
        let reference = convert(&std::fs::read(&src).unwrap(), &Settings::default())
            .unwrap()
            .jpeg;
        let variants: &[(&str, &[&str])] = &[
            ("zip-pred2", &["-c", "zip:2"]),
            ("zip", &["-c", "zip"]),
            ("lzw-pred2", &["-c", "lzw:2"]),
            ("packbits", &["-c", "packbits"]),
            ("big-endian", &["-B", "-c", "none"]),
            ("tiled", &["-t", "-w", "64", "-l", "64", "-c", "zip:2"]),
            ("planar", &["-p", "separate", "-c", "zip"]),
            ("strips-16-rows", &["-r", "16", "-c", "lzw"]),
            ("bigtiff", &["-8", "-c", "zip:2"]),
        ];
        for (name, args) in variants {
            if *name == "planar" && bits_label == "16" {
                continue; // libtiff's tiffcp cannot write planar 16-bit.
            }
            let out = dir.join(format!("{name}-{bits_label}.tif"));
            let status = Command::new(&tiffcp)
                .args(*args)
                .arg(&src)
                .arg(&out)
                .status()
                .unwrap();
            assert!(status.success(), "tiffcp {name}");
            let bytes = std::fs::read(&out).unwrap();
            let jpeg = convert(&bytes, &Settings::default())
                .unwrap_or_else(|e| panic!("{name} ({bits_label}-bit): {e}"))
                .jpeg;
            assert_eq!(
                jpeg, reference,
                "{name} ({bits_label}-bit) decoded to different pixels"
            );
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The ZIP fast path (decode/strips.rs) against libtiff-written files: the
/// decoded samples must equal the source exactly, in every strip layout,
/// byte order and predictor combination Adobe-style writers produce.
#[test]
fn libtiff_zip_variants_decode_to_the_exact_source_samples() {
    let Some(tiffcp) = require_tool("tiffcp") else {
        return;
    };
    let dir = temp_dir("tiffcp-zip");
    let rgb16 = photo_like(203, 117, 12);
    for (label, img) in [
        ("rgb16", rgb16.clone()),
        ("rgb8", rgb16.to_8bit()),
        ("gray16", rgb16.to_gray()),
        ("gray8", rgb16.to_gray().to_8bit()),
    ] {
        let src = dir.join(format!("src-{label}.tif"));
        std::fs::write(&src, encode_tiff_raw(&img, false, None)).unwrap();
        let variants: &[(&str, &[&str])] = &[
            ("pred2", &["-c", "zip:2"]),
            ("no-predictor", &["-c", "zip"]),
            ("big-endian-pred2", &["-B", "-c", "zip:2"]),
            ("big-endian", &["-B", "-c", "zip"]),
            ("1-row-strips", &["-r", "1", "-c", "zip:2"]),
            ("odd-strips", &["-r", "13", "-c", "zip:2"]),
            ("one-strip", &["-r", "117", "-c", "zip:2"]),
            ("level-1", &["-c", "zip:p1:2"]),
            ("level-9", &["-c", "zip:p9:2"]),
            ("bigtiff", &["-8", "-B", "-c", "zip:2"]),
            ("planar", &["-p", "separate", "-r", "10", "-c", "zip:2"]),
        ];
        for (name, args) in variants {
            if *name == "planar" && label.ends_with("16") {
                continue; // libtiff's tiffcp cannot write planar 16-bit.
            }
            let out = dir.join(format!("{label}-{name}.tif"));
            let status = Command::new(&tiffcp)
                .args(*args)
                .arg(&src)
                .arg(&out)
                .status()
                .unwrap();
            assert!(status.success(), "tiffcp {label} {name}");
            let decoded = decode(&std::fs::read(&out).unwrap())
                .unwrap_or_else(|e| panic!("{label} {name}: {e}"));
            assert_eq!(decoded.info.compression, "Deflate (ZIP)", "{label} {name}");
            assert!(
                decoded.samples == img.samples,
                "{label} {name}: samples differ from the source"
            );
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn libjpeg_turbo_decodes_our_output_faithfully() {
    let Some(djpeg) = require_tool("djpeg") else {
        return;
    };
    let dir = temp_dir("djpeg");
    let img = photo_like(301, 199, 4);
    let tiff = encode_tiff_raw(&img, false, None);
    let reference = to_unit(&img.samples);
    for (label, progressive, chroma) in [
        ("prog-444", Progressive::Standard, Chroma::S444),
        ("seq-420", Progressive::Sequential, Chroma::S420),
        ("search-422", Progressive::Search, Chroma::S422),
    ] {
        let s = Settings {
            quality: 92.0,
            progressive,
            chroma,
            ..Default::default()
        };
        let jpeg = convert(&tiff, &s).unwrap().jpeg;
        let path = dir.join(format!("{label}.jpg"));
        std::fs::write(&path, &jpeg).unwrap();
        let ppm = dir.join(format!("{label}.ppm"));
        let out = Command::new(&djpeg)
            .arg("-outfile")
            .arg(&ppm)
            .arg(&path)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "djpeg failed on {label}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            out.stderr.is_empty(),
            "djpeg warned on {label}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let (w, h, c, px) = read_pnm(&ppm);
        assert_eq!((w, h, c), (301, 199, 3));
        // Independent decoders must agree closely (they differ only in IDCT
        // rounding and chroma upsampling) ...
        let (_, _, ours) = common::decode_f32(&jpeg);
        let ours8: Vec<f32> = ours.iter().map(|v| (v * 255.0).round() / 255.0).collect();
        let agree = psnr(&px, &ours8);
        assert!(
            agree > 40.0,
            "{label}: libjpeg-turbo vs zenjpeg decode only {agree:.2} dB apart"
        );
        // ... and both must be close to the source.
        let p = psnr(&px, &reference);
        assert!(p > 32.0, "{label}: PSNR {p:.2} dB via libjpeg-turbo");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn grayscale_output_is_a_single_component_jpeg_for_libjpeg() {
    let Some(djpeg) = require_tool("djpeg") else {
        return;
    };
    let dir = temp_dir("djpeg-gray");
    let img = photo_like(64, 40, 2).to_gray();
    let jpeg = convert(&encode_tiff_raw(&img, true, None), &Settings::default())
        .unwrap()
        .jpeg;
    let path = dir.join("g.jpg");
    std::fs::write(&path, &jpeg).unwrap();
    let pgm = dir.join("g.pgm");
    assert!(
        Command::new(&djpeg)
            .arg("-outfile")
            .arg(&pgm)
            .arg(&path)
            .status()
            .unwrap()
            .success()
    );
    let (w, h, c, px) = read_pnm(&pgm);
    assert_eq!((w, h, c), (64, 40, 1));
    assert!(psnr(&px, &to_unit(&img.samples)) > 36.0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn planar_tiles_with_partial_edges_fail_cleanly_and_full_tiles_decode_exactly() {
    let Some(tiffcp) = require_tool("tiffcp") else {
        return;
    };
    let dir = temp_dir("planar-tiles");
    for (w, h, partial) in [(35u32, 33u32, true), (32, 32, false)] {
        let img = photo_like(w, h, 7).to_8bit();
        let src = dir.join(format!("src-{w}.tif"));
        std::fs::write(&src, encode_tiff_raw(&img, false, None)).unwrap();
        let out = dir.join(format!("tiled-{w}.tif"));
        let st = Command::new(&tiffcp)
            .args([
                "-p", "separate", "-t", "-w", "16", "-l", "16", "-c", "zip:2",
            ])
            .arg(&src)
            .arg(&out)
            .status()
            .unwrap();
        assert!(st.success());
        let bytes = std::fs::read(&out).unwrap();
        let r = pixelpareto_core::decode::decode(&bytes);
        if partial {
            assert_eq!(r.err().map(|e| e.code()), Some("unsupported-tiff"));
        } else {
            assert_eq!(
                r.unwrap().samples,
                img.samples,
                "planar tiles must decode exactly"
            );
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// JPEG-compressed TIFF (libtiff `-c jpeg`, as Photoshop can write) is
/// rejected with its own explanation.
#[test]
fn jpeg_compressed_tiff_is_rejected_with_guidance() {
    let Some(tiffcp) = require_tool("tiffcp") else {
        return;
    };
    let dir = temp_dir("tiff-jpeg");
    let src = dir.join("src.tif");
    std::fs::write(
        &src,
        encode_tiff_raw(&photo_like(64, 48, 5).to_8bit(), false, None),
    )
    .unwrap();
    let out = dir.join("jpeg.tif");
    let st = Command::new(&tiffcp)
        .args(["-c", "jpeg", "-r", "16"])
        .arg(&src)
        .arg(&out)
        .status()
        .unwrap();
    assert!(st.success(), "tiffcp -c jpeg");
    let e = decode(&std::fs::read(&out).unwrap()).unwrap_err();
    assert_eq!(e.code(), "unsupported-tiff");
    assert!(e.to_string().contains("JPEG-compressed"), "{e}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Multi-page TIFFs (darktable's "export masks" adds float mask pages;
/// pyramids add reduced-resolution pages): only the first page is
/// converted, and the other pages never cause an error.
#[test]
fn multi_page_tiff_converts_the_first_page() {
    let Some(tiffcp) = require_tool("tiffcp") else {
        return;
    };
    let dir = temp_dir("tiff-pages");
    let img = photo_like(64, 48, 6);
    let first = dir.join("first.tif");
    std::fs::write(&first, encode_tiff_raw(&img, false, None)).unwrap();
    let mask = dir.join("mask.tif");
    let mut buf = std::io::Cursor::new(Vec::new());
    tiff::encoder::TiffEncoder::new(&mut buf)
        .unwrap()
        .write_image::<tiff::encoder::colortype::Gray32Float>(32, 24, &[0.5f32; 32 * 24])
        .unwrap();
    std::fs::write(&mask, buf.into_inner()).unwrap();
    let small = dir.join("small.tif");
    std::fs::write(
        &small,
        encode_tiff_raw(&photo_like(32, 24, 7).to_8bit(), false, None),
    )
    .unwrap();
    let reference = convert(&std::fs::read(&first).unwrap(), &Settings::default())
        .unwrap()
        .jpeg;
    for (name, second, args) in [
        ("masks", &mask, ["-c", "zip:2"]),
        ("pyramid", &small, ["-c", "lzw:2"]),
    ] {
        let out = dir.join(format!("{name}.tif"));
        let st = Command::new(&tiffcp)
            .args(args)
            .arg(&first)
            .arg(second)
            .arg(&out)
            .status()
            .unwrap();
        assert!(st.success(), "tiffcp {name}");
        let bytes = std::fs::read(&out).unwrap();
        // The file really has a second page with the other image's size.
        let mut pages = tiff::decoder::Decoder::new(std::io::Cursor::new(&bytes)).unwrap();
        assert!(pages.more_images(), "{name}: single page");
        pages.next_image().unwrap();
        assert_eq!(pages.dimensions().unwrap(), (32, 24), "{name}");
        let jpeg = convert(&bytes, &Settings::default())
            .unwrap_or_else(|e| panic!("{name}: {e}"))
            .jpeg;
        assert_eq!(jpeg, reference, "{name}: not the first page");
    }
    let _ = std::fs::remove_dir_all(&dir);
}
