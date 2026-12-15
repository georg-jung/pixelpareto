//! `pixelpareto bench`: speed and quality/size measurements on synthetic
//! photo-like images (no personal photos needed), a public corpus
//! (`scripts/download-corpus.sh`) or a local folder of photos.
//!
//! Suites:
//! - `speed`: full 24 MP encode time per configuration (decode excluded).
//! - `decode`: 24 MP 16-bit TIFF decode time, uncompressed vs ZIP with the
//!   horizontal predictor (as Lightroom writes it).
//! - `pareto`: quality sweeps per image for zenjpeg (balanced, fast) and the
//!   external encoders found (jpegli, MozJPEG, libjpeg-turbo), compared per
//!   image at *equal SSIMULACRA2* (BD-rate), not at equal "quality" numbers
//!   (which mean different things in each encoder); see [`pareto`].
//! - `chroma`: 4:2:0 vs 4:4:4 at equal SSIMULACRA2, to check the automatic
//!   chroma threshold.

pub mod bdrate;
pub mod encoders;
mod pareto;

use std::fmt::Write as _;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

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
    let limit: Option<usize> = a.parsed(&["--limit"])?;
    let qualities_arg = a.value(&["--qualities"])?;
    let qualities = match &qualities_arg {
        Some(v) => v
            .split(',')
            .map(|q| match q.trim().parse::<u8>() {
                Ok(q @ 1..=100) => Ok(q),
                _ => Err(format!("invalid quality '{q}' in --qualities")),
            })
            .collect::<Result<Vec<u8>, String>>()?,
        None => pareto::DEFAULT_QUALITIES.to_vec(),
    };
    let window = match a.value(&["--range"])? {
        Some(v) => {
            let (lo, hi) = v
                .split_once(':')
                .and_then(|(l, h)| {
                    Some((l.trim().parse::<f64>().ok()?, h.trim().parse::<f64>().ok()?))
                })
                .filter(|(l, h)| l < h)
                .ok_or_else(|| format!("invalid --range '{v}' (expected LO:HI, e.g. 70:90)"))?;
            Some((lo, hi))
        }
        None => None,
    };
    let decoder = a.value(&["--decoder"])?;
    let points = a.value(&["--points"])?.map(PathBuf::from);
    if points.is_some() && (decoder.is_some() || qualities_arg.is_some()) {
        return Err(
            "--decoder and --qualities have no effect with --points (points.csv holds the scores)"
                .into(),
        );
    }
    let decoder = pareto::Decoder::from_name(decoder.as_deref().unwrap_or("zenjpeg"))?;
    let mut tool_opts = encoders::ToolOptions::parse(&mut a)?;
    // The chroma suite compares zenjpeg with itself.
    tool_opts.external &= suite != "chroma";
    if let Some(extra) = a.positionals()?.first() {
        return Err(format!(
            "unexpected argument '{extra}' (images go with --images DIR)"
        ));
    }
    if !matches!(
        suite.as_str(),
        "all" | "speed" | "decode" | "pareto" | "chroma"
    ) {
        return Err(format!("unknown suite '{suite}'"));
    }
    if points.is_some() && !matches!(suite.as_str(), "pareto" | "chroma") {
        return Err("--points needs --suite pareto or chroma".into());
    }
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let all = suite == "all";

    let mut report = String::new();
    if all || suite == "speed" {
        report.push_str(&speed(width, height, runs)?);
    }
    if all || suite == "decode" {
        report.push_str(&decode_speed(width, height, runs)?);
    }
    let opts = pareto::Options {
        qualities,
        window,
        decoder,
        chroma_only: suite == "chroma",
    };
    if let Some(points) = &points {
        report.push_str(&pareto::reanalyze(points, &opts, &out_dir)?);
    } else if all || suite == "pareto" || suite == "chroma" {
        // Quality sweeps are many encodes; synthetic images are ~4–6 MP.
        let (pw, ph) = (width.min(3000), height.min(2000));
        let (source, corpus_label) = match &images_dir {
            Some(dir) => {
                let mut files = pareto::list_images(dir)?;
                if let Some(n) = limit {
                    files.truncate(n);
                }
                let label = format!("{} file(s) from a local folder", files.len());
                (pareto::Source::Files(files), label)
            }
            None => {
                let n = limit.unwrap_or(3) as u64;
                (
                    pareto::Source::Synthetic {
                        width: pw,
                        height: ph,
                        seeds: (1..=n).collect(),
                    },
                    format!("{n} synthetic photo-like images, {pw}×{ph}, 16-bit"),
                )
            }
        };
        let tools = encoders::discover(&tool_opts)?;
        for s in tools.skipped.iter().filter(|_| suite != "chroma") {
            eprintln!("pareto: skipped {s}");
        }
        let timer = encoders::Timer::detect();
        report.push_str(&pareto::run(
            &source,
            &tools,
            timer,
            &opts,
            &corpus_label,
            &out_dir,
        )?);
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
            "q90 auto(4:4:4) standard balanced (earlier default)",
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
        let t = bdrate::median(times).unwrap_or(0.0);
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
    let j = encode(&input(&img), &configs[0].1, &mut |_| {}).map_err(|e| e.to_string())?;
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
        let t = bdrate::median(times).unwrap_or(0.0);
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

/// Hidden command `pixelpareto bench-score REF JPEG [--decoder zenjpeg|djpeg]`:
/// the benchmark's SSIMULACRA2 and PSNR for one JPEG, to cross-check the
/// metric against other implementations (e.g. libjxl's `ssimulacra2`).
pub fn score(argv: Vec<String>) -> Result<ExitCode, String> {
    let mut a = Args::new(argv);
    let decoder = a.value(&["--decoder"])?.unwrap_or_else(|| "zenjpeg".into());
    let decoder = pareto::Decoder::from_name(&decoder)?;
    let [reference, jpeg] = <[String; 2]>::try_from(a.positionals()?)
        .map_err(|_| "expected REFERENCE and JPEG".to_string())?;
    let img = pareto::Source::Files(vec![PathBuf::from(&reference)])
        .load(0)?
        .ok_or("reference is not RGB")?;
    let jpeg = std::fs::read(&jpeg).map_err(|e| format!("{jpeg}: {e}"))?;
    let m = decoder.score(&input(&img), &jpeg)?;
    println!("ssimulacra2 {:.4} psnr {:.3}", m.ssimulacra2, m.psnr);
    Ok(ExitCode::SUCCESS)
}
