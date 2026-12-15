//! `pixelpareto bench`: speed and quality/size measurements on synthetic
//! photo-like images (no personal photos needed).
//!
//! Suites:
//! - `speed`: full 24 MP encode time per configuration (decode excluded).
//! - `decode`: 24 MP 16-bit TIFF decode time, uncompressed vs ZIP with the
//!   horizontal predictor (as Lightroom writes it).
//! - `pareto`: bits per pixel vs SSIMULACRA2 across qualities for each
//!   effort and chroma mode, plus libjpeg-turbo (`cjpeg`, if installed) as a
//!   conventional baseline, compared at *equal SSIMULACRA2*, not at equal
//!   "quality" numbers (which mean different things in each encoder).
//! - `chroma`: 4:2:0 vs 4:4:4 at equal SSIMULACRA2, to check the automatic
//!   chroma threshold.

use std::fmt::Write as _;
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::Instant;

use pixelpareto_core::decode::Samples;
use pixelpareto_core::encode::{EncodeInput, EncodeParams, encode};
use pixelpareto_core::metrics::measure;
use pixelpareto_core::settings::{Chroma, Effort, Progressive};
use pixelpareto_core::synth::{SynthImage, TiffCompression, TiffOptions, encode_tiff, photo_like};

use crate::args::Args;

fn input(img: &SynthImage) -> EncodeInput<'_> {
    EncodeInput {
        width: img.width,
        height: img.height,
        channels: img.channels,
        samples: &img.samples,
    }
}

fn params(q: f32, chroma: Chroma, progressive: Progressive, effort: Effort) -> EncodeParams {
    EncodeParams {
        quality: q,
        chroma: Some(chroma),
        progressive,
        effort,
        adaptive_quantization: true,
    }
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(f64::total_cmp);
    v[v.len() / 2]
}

#[derive(Clone, serde::Serialize)]
struct Point {
    encoder: String,
    quality: f32,
    bpp: f64,
    ssimulacra2: f64,
    psnr: f64,
}

pub fn run(argv: Vec<String>) -> Result<ExitCode, String> {
    let mut a = Args::new(argv);
    let width: u32 = a.parsed(&["--width"])?.unwrap_or(6000);
    let height: u32 = a.parsed(&["--height"])?.unwrap_or(4000);
    let runs: usize = a.parsed(&["--runs"])?.unwrap_or(3).max(1);
    let suite = a.value(&["--suite"])?.unwrap_or_else(|| "all".into());
    let out_dir = PathBuf::from(
        a.value(&["--out"])?
            .unwrap_or_else(|| "bench-results".into()),
    );
    let images_dir = a.value(&["--images"])?.map(PathBuf::from);
    a.positionals()?;
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let all = suite == "all";

    let mut report = String::new();
    if all || suite == "speed" {
        report.push_str(&speed(width, height, runs)?);
    }
    if all || suite == "decode" {
        report.push_str(&decode_speed(width, height, runs)?);
    }
    if all || suite == "pareto" || suite == "chroma" {
        // Quality sweeps are many encodes; use ~4–6 MP images.
        let (pw, ph) = (width.min(3000), height.min(2000));
        let images = match &images_dir {
            Some(dir) => load_images(dir)?,
            None => [1u64, 2, 3]
                .iter()
                .map(|&s| photo_like(pw, ph, s))
                .collect(),
        };
        let corpus_label = match &images_dir {
            Some(dir) => format!("{} image(s) from {}", images.len(), dir.display()),
            None => format!("3 synthetic photo-like images, {pw}×{ph}"),
        };
        let points = pareto(&images, suite == "chroma")?;
        let csv: String = std::iter::once("encoder,quality,bpp,ssimulacra2,psnr\n".to_string())
            .chain(points.iter().map(|p| {
                format!(
                    "{},{},{:.5},{:.3},{:.3}\n",
                    p.encoder, p.quality, p.bpp, p.ssimulacra2, p.psnr
                )
            }))
            .collect();
        std::fs::write(out_dir.join("pareto.csv"), csv).map_err(|e| e.to_string())?;
        report.push_str(&summarize(&points, &corpus_label));
    }
    println!("{report}");
    std::fs::write(out_dir.join("summary.md"), &report).map_err(|e| e.to_string())?;
    eprintln!("results written to {}", out_dir.display());
    Ok(ExitCode::SUCCESS)
}

fn speed(width: u32, height: u32, runs: usize) -> Result<String, String> {
    let img = photo_like(width, height, 1);
    let mp = f64::from(width) * f64::from(height) / 1e6;
    let mut out = format!(
        "## Encode speed ({width}×{height}, {mp:.1} MP, 16-bit RGB, single thread, median of {runs})\n\n\
         | configuration | time | MP/s | size | bpp |\n|---|---:|---:|---:|---:|\n"
    );
    let configs = [
        (
            "q90 auto(4:4:4) standard balanced (default)",
            params(90.0, Chroma::S444, Progressive::Standard, Effort::Balanced),
        ),
        (
            "q90 4:4:4 standard fast",
            params(90.0, Chroma::S444, Progressive::Standard, Effort::Fast),
        ),
        (
            "q90 4:4:4 search balanced",
            params(90.0, Chroma::S444, Progressive::Search, Effort::Balanced),
        ),
        (
            "q90 4:4:4 sequential balanced",
            params(
                90.0,
                Chroma::S444,
                Progressive::Sequential,
                Effort::Balanced,
            ),
        ),
        (
            "q80 4:2:0 standard balanced",
            params(80.0, Chroma::S420, Progressive::Standard, Effort::Balanced),
        ),
        (
            "q95 4:4:4 standard balanced",
            params(95.0, Chroma::S444, Progressive::Standard, Effort::Balanced),
        ),
    ];
    for (name, p) in configs {
        let mut times = Vec::new();
        let mut size = 0;
        for _ in 0..runs {
            let t = Instant::now();
            let j = encode(&input(&img), &p, &mut |_| {}).map_err(|e| e.to_string())?;
            times.push(t.elapsed().as_secs_f64());
            size = j.len();
        }
        let t = median(times);
        let _ = writeln!(
            out,
            "| {name} | {:.2} s | {:.1} | {:.2} MB | {:.3} |",
            t,
            mp / t,
            size as f64 / 1e6,
            size as f64 * 8.0 / (mp * 1e6)
        );
        eprintln!("speed: {name}: {t:.2} s");
    }
    let t = Instant::now();
    let j = encode(&input(&img), &configs[0].1, &mut |_| {}).map_err(|e| e.to_string())?;
    let _ = t;
    let t = Instant::now();
    measure(&input(&img), &j).map_err(|e| e.to_string())?;
    let _ = writeln!(
        out,
        "\nQuality measurement (decode + PSNR + SSIMULACRA2): {:.2} s\n",
        t.elapsed().as_secs_f64()
    );
    Ok(out)
}

fn decode_speed(width: u32, height: u32, runs: usize) -> Result<String, String> {
    let img = photo_like(width, height, 1);
    let mut out = format!(
        "## Decode speed ({width}×{height}, 16-bit RGB TIFF, single thread, median of {runs})\n\n\
         | compression | file size | time |\n|---|---:|---:|\n"
    );
    for (name, compression, predictor) in [
        ("none", TiffCompression::None, false),
        ("ZIP + predictor", TiffCompression::Deflate, true),
        ("LZW + predictor", TiffCompression::Lzw, true),
    ] {
        let opts = TiffOptions {
            compression,
            predictor,
            ..TiffOptions::default()
        };
        let bytes = encode_tiff(&img, &opts).map_err(|e| e.to_string())?;
        let mut times = Vec::new();
        for _ in 0..runs {
            let t = Instant::now();
            let d = pixelpareto_core::decode::decode(&bytes).map_err(|e| e.to_string())?;
            times.push(t.elapsed().as_secs_f64());
            drop(d);
        }
        let t = median(times);
        let _ = writeln!(
            out,
            "| {name} | {:.1} MB | {:.0} ms |",
            bytes.len() as f64 / 1e6,
            t * 1e3
        );
        eprintln!("decode: {name}: {:.0} ms", t * 1e3);
    }
    out.push('\n');
    Ok(out)
}

/// Load TIFF/PNG files as encoder input (upright, after the color stage),
/// so benchmarks can run on real photographs locally.
fn load_images(dir: &std::path::Path) -> Result<Vec<SynthImage>, String> {
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| format!("cannot read {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(pixelpareto_core::naming::is_input)
        })
        .collect();
    names.sort();
    let mut out = Vec::new();
    for p in names {
        let bytes = std::fs::read(&p).map_err(|e| e.to_string())?;
        let mut img = pixelpareto_core::decode::decode(&bytes)
            .map_err(|e| format!("{}: {e}", p.display()))?;
        let o = img.orientation;
        pixelpareto_core::orientation::make_upright(&mut img, o);
        if img.channels != 3 {
            continue;
        }
        let samples = match img.samples {
            Samples::U16(v) => Samples::U16(v),
            Samples::U8(v) => Samples::U16(v.iter().map(|&s| u16::from(s) * 257).collect()),
        };
        out.push(SynthImage {
            width: img.width,
            height: img.height,
            channels: 3,
            samples,
        });
    }
    if out.is_empty() {
        return Err(format!("no RGB TIFF/PNG images in {}", dir.display()));
    }
    Ok(out)
}

fn pareto(images: &[SynthImage], chroma_only: bool) -> Result<Vec<Point>, String> {
    let qualities = [
        70.0f32, 75.0, 80.0, 85.0, 88.0, 90.0, 92.0, 94.0, 96.0, 98.0,
    ];
    let mut variants: Vec<(String, Chroma, Effort)> = vec![
        (
            "zenjpeg balanced 4:4:4".into(),
            Chroma::S444,
            Effort::Balanced,
        ),
        (
            "zenjpeg balanced 4:2:0".into(),
            Chroma::S420,
            Effort::Balanced,
        ),
    ];
    if !chroma_only {
        variants.push(("zenjpeg fast 4:4:4".into(), Chroma::S444, Effort::Fast));
    }
    let pixels: f64 = images
        .iter()
        .map(|i| f64::from(i.width) * f64::from(i.height))
        .sum();
    let mut points = Vec::new();
    for (name, chroma, effort) in &variants {
        for &q in &qualities {
            let (mut bytes, mut ss, mut ps) = (0usize, 0.0, 0.0);
            for img in images {
                let j = encode(
                    &input(img),
                    &params(q, *chroma, Progressive::Standard, *effort),
                    &mut |_| {},
                )
                .map_err(|e| e.to_string())?;
                let m = measure(&input(img), &j).map_err(|e| e.to_string())?;
                bytes += j.len();
                ss += m.ssimulacra2;
                ps += m.psnr;
            }
            let n = images.len() as f64;
            points.push(Point {
                encoder: name.clone(),
                quality: q,
                bpp: bytes as f64 * 8.0 / pixels,
                ssimulacra2: ss / n,
                psnr: ps / n,
            });
            eprintln!("pareto: {name} q{q}: ssimulacra2 {:.1}", ss / n);
        }
    }
    if !chroma_only && which("cjpeg") {
        for (name, sample) in [
            ("libjpeg-turbo 4:2:0", "2x2"),
            ("libjpeg-turbo 4:4:4", "1x1"),
        ] {
            for q in [70u8, 75, 80, 85, 88, 90, 92, 94, 96, 98] {
                let (mut bytes, mut ss, mut ps) = (0usize, 0.0, 0.0);
                for img in images {
                    let j = cjpeg(img, q, sample)?;
                    let m = measure(&input(img), &j).map_err(|e| e.to_string())?;
                    bytes += j.len();
                    ss += m.ssimulacra2;
                    ps += m.psnr;
                }
                let n = images.len() as f64;
                points.push(Point {
                    encoder: name.into(),
                    quality: f32::from(q),
                    bpp: bytes as f64 * 8.0 / pixels,
                    ssimulacra2: ss / n,
                    psnr: ps / n,
                });
            }
        }
    }
    Ok(points)
}

fn which(tool: &str) -> bool {
    Command::new(tool).arg("-version").output().is_ok()
}

/// Encode with libjpeg-turbo from the 8-bit rounding of the image. Pixels
/// are piped through stdin, so no copy of a (possibly private) photo is
/// left on disk.
fn cjpeg(img: &SynthImage, q: u8, sample: &str) -> Result<Vec<u8>, String> {
    use std::io::Write;
    use std::process::Stdio;
    let Samples::U16(v) = &img.samples else {
        return Err("expected 16-bit".into());
    };
    let mut ppm = format!("P6\n{} {}\n255\n", img.width, img.height).into_bytes();
    ppm.extend(
        v.iter()
            .map(|&s| ((u32::from(s) * 255 + 32767) / 65535) as u8),
    );
    let mut child = Command::new("cjpeg")
        .args([
            "-quality",
            &q.to_string(),
            "-optimize",
            "-progressive",
            "-sample",
            sample,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    // Write on a thread while the output is drained, to avoid a pipe deadlock.
    let writer = std::thread::spawn(move || stdin.write_all(&ppm));
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    writer
        .join()
        .map_err(|_| "writer thread panicked".to_string())?
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "cjpeg failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(out.stdout)
}

/// bpp needed to reach `target` SSIMULACRA2, by linear interpolation along the curve.
fn bpp_at(points: &[&Point], target: f64) -> Option<f64> {
    let mut pts: Vec<&&Point> = points.iter().collect();
    pts.sort_by(|a, b| a.ssimulacra2.total_cmp(&b.ssimulacra2));
    pts.windows(2).find_map(|w| {
        let (a, b) = (w[0], w[1]);
        (a.ssimulacra2 <= target && target <= b.ssimulacra2 && b.ssimulacra2 > a.ssimulacra2).then(
            || {
                let t = (target - a.ssimulacra2) / (b.ssimulacra2 - a.ssimulacra2);
                a.bpp + t * (b.bpp - a.bpp)
            },
        )
    })
}

fn summarize(points: &[Point], corpus: &str) -> String {
    let mut encoders: Vec<&str> = points.iter().map(|p| p.encoder.as_str()).collect();
    encoders.dedup();
    let mut out = format!(
        "## Size at equal SSIMULACRA2 vs libjpeg-turbo with the same chroma subsampling\n\n\
         Corpus: {corpus}. Metric against the 16-bit source; libjpeg-turbo gets the 8-bit rounding \
         (`cjpeg -optimize -progressive`). Negative = smaller files than libjpeg-turbo at the same score.\n\n\
         | encoder | SSIMULACRA2 | bpp | libjpeg-turbo bpp | difference |\n|---|---:|---:|---:|---:|\n"
    );
    for e in encoders.iter().filter(|e| e.starts_with("zenjpeg")) {
        let chroma = if e.ends_with("4:2:0") {
            "4:2:0"
        } else {
            "4:4:4"
        };
        let base_name = format!("libjpeg-turbo {chroma}");
        let mine: Vec<&Point> = points.iter().filter(|p| p.encoder == *e).collect();
        let base: Vec<&Point> = points.iter().filter(|p| p.encoder == base_name).collect();
        if base.is_empty() {
            continue;
        }
        let range = |v: &[&Point]| {
            let lo = v
                .iter()
                .map(|p| p.ssimulacra2)
                .fold(f64::INFINITY, f64::min);
            let hi = v
                .iter()
                .map(|p| p.ssimulacra2)
                .fold(f64::NEG_INFINITY, f64::max);
            (lo, hi)
        };
        let ((a0, a1), (b0, b1)) = (range(&mine), range(&base));
        let (lo, hi) = (a0.max(b0), a1.min(b1));
        if hi <= lo {
            continue;
        }
        for k in 0..4 {
            let t = lo + (hi - lo) * (0.1 + 0.8 * f64::from(k) / 3.0);
            if let (Some(m), Some(b)) = (bpp_at(&mine, t), bpp_at(&base, t)) {
                let _ = writeln!(
                    out,
                    "| {e} | {t:.1} | {m:.3} | {b:.3} | {:+.1}% |",
                    (m / b - 1.0) * 100.0
                );
            }
        }
    }
    out.push('\n');
    out
}
