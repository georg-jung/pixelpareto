//! `pixelpareto bench`: speed and quality/size measurements on synthetic
//! photo-like images (no personal photos needed).
//!
//! Suites:
//! - `speed`: full 24 MP encode time per configuration (decode excluded).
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
use pixelpareto_core::synth::{SynthImage, photo_like};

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
    a.positionals()?;
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let all = suite == "all";

    let mut report = String::new();
    if all || suite == "speed" {
        report.push_str(&speed(width, height, runs)?);
    }
    if all || suite == "pareto" || suite == "chroma" {
        // Quality sweeps are many encodes; use a 6 MP image per seed.
        let (pw, ph) = (width.min(3000), height.min(2000));
        let points = pareto(pw, ph, suite == "chroma")?;
        let csv: String = std::iter::once("encoder,quality,bpp,ssimulacra2,psnr\n".to_string())
            .chain(points.iter().map(|p| {
                format!(
                    "{},{},{:.5},{:.3},{:.3}\n",
                    p.encoder, p.quality, p.bpp, p.ssimulacra2, p.psnr
                )
            }))
            .collect();
        std::fs::write(out_dir.join("pareto.csv"), csv).map_err(|e| e.to_string())?;
        report.push_str(&summarize(&points));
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
            "q90 4:4:4 search max",
            params(90.0, Chroma::S444, Progressive::Search, Effort::Max),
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

fn pareto(width: u32, height: u32, chroma_only: bool) -> Result<Vec<Point>, String> {
    let seeds = [1u64, 2, 3];
    let images: Vec<SynthImage> = seeds
        .iter()
        .map(|&s| photo_like(width, height, s))
        .collect();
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
        variants.push(("zenjpeg max 4:4:4".into(), Chroma::S444, Effort::Max));
        variants.push(("zenjpeg max 4:2:0".into(), Chroma::S420, Effort::Max));
    }
    let pixels = f64::from(width) * f64::from(height) * images.len() as f64;
    let mut points = Vec::new();
    for (name, chroma, effort) in &variants {
        for &q in &qualities {
            let (mut bytes, mut ss, mut ps) = (0usize, 0.0, 0.0);
            for img in &images {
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
                for img in &images {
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

/// Encode with libjpeg-turbo from the 8-bit rounding of the image.
fn cjpeg(img: &SynthImage, q: u8, sample: &str) -> Result<Vec<u8>, String> {
    let Samples::U16(v) = &img.samples else {
        return Err("expected 16-bit".into());
    };
    let mut ppm = format!("P6\n{} {}\n255\n", img.width, img.height).into_bytes();
    ppm.extend(
        v.iter()
            .map(|&s| ((u32::from(s) * 255 + 32767) / 65535) as u8),
    );
    let dir = std::env::temp_dir().join(format!("pp-bench-{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let src = dir.join("in.ppm");
    std::fs::write(&src, ppm).map_err(|e| e.to_string())?;
    let out = Command::new("cjpeg")
        .args([
            "-quality",
            &q.to_string(),
            "-optimize",
            "-progressive",
            "-sample",
            sample,
        ])
        .arg(&src)
        .output()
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

fn summarize(points: &[Point]) -> String {
    let mut encoders: Vec<&str> = points.iter().map(|p| p.encoder.as_str()).collect();
    encoders.dedup();
    let targets = [70.0, 80.0, 85.0, 90.0];
    let mut out = String::from(
        "## Bits per pixel needed for a given SSIMULACRA2 (lower is better)\n\n\
         Synthetic photo-like images (3 seeds), 16-bit sRGB source, metric against the 16-bit source.\n\n| encoder |",
    );
    for t in targets {
        let _ = write!(out, " SSIMULACRA2 {t} |");
    }
    out.push_str("\n|---|");
    out.push_str(&"---:|".repeat(targets.len()));
    out.push('\n');
    let base: Vec<Option<f64>> = targets
        .iter()
        .map(|&t| {
            bpp_at(
                &points
                    .iter()
                    .filter(|p| p.encoder == "libjpeg-turbo 4:2:0")
                    .collect::<Vec<_>>(),
                t,
            )
        })
        .collect();
    for e in &encoders {
        let mine: Vec<&Point> = points.iter().filter(|p| p.encoder == *e).collect();
        let _ = write!(out, "| {e} |");
        for (i, &t) in targets.iter().enumerate() {
            match (bpp_at(&mine, t), base[i]) {
                (Some(b), Some(r)) if *e != "libjpeg-turbo 4:2:0" => {
                    let _ = write!(out, " {b:.3} ({:+.1}%) |", (b / r - 1.0) * 100.0);
                }
                (Some(b), _) => {
                    let _ = write!(out, " {b:.3} |");
                }
                (None, _) => out.push_str(" – |"),
            }
        }
        out.push('\n');
    }
    out.push_str("\nPercentages are relative to libjpeg-turbo 4:2:0 (`cjpeg -optimize -progressive`) at the same SSIMULACRA2.\n\n");
    out
}
