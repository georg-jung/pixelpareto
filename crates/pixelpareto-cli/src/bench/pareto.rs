//! `pareto` and `chroma` suites: quality sweeps per image and encoder,
//! compared per image at equal SSIMULACRA2 (BD-rate), then aggregated.
//!
//! Every encoder runs as its own process on a temporary PPM of the image
//! (16-bit for zenjpeg and jpegli, the 8-bit rounding for MozJPEG and
//! libjpeg-turbo). Every JPEG is scored against the same 16-bit reference.
//! Temporary files live in one directory, removed when the run ends.

use std::fmt::Write as _;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use pixelpareto_core::decode::Samples;
use pixelpareto_core::encode::EncodeInput;
use pixelpareto_core::metrics::{Metrics, measure, measure_decoded};
use pixelpareto_core::synth::{SynthImage, photo_like};

use super::bdrate::{self, RdPoint};
use super::encoders::{self, Cost, Encoder, Family, Sub, Timer, Toolset};

/// The app's default encoder configuration (the chroma suite uses only this).
const DEFAULT_ZENJPEG: &str = "zenjpeg balanced";

/// Minimum SSIMULACRA2 range both curves must cover for an image to count.
const MIN_OVERLAP: f64 = 2.0;
/// Bootstrap resamples for the confidence intervals (fixed seed).
const RESAMPLES: usize = 10_000;

pub const DEFAULT_QUALITIES: [u8; 12] = [60, 65, 70, 75, 80, 84, 87, 90, 92, 94, 96, 98];

/// Which decoder turns JPEGs back into pixels for scoring.
pub enum Decoder {
    /// zenjpeg's decoder (as `pixelpareto convert --measure`).
    Zenjpeg,
    /// libjpeg-turbo's `djpeg`, an independent decoder (most viewers and
    /// browsers use libjpeg-turbo).
    Djpeg(PathBuf, String),
}

impl Decoder {
    /// `zenjpeg` or `djpeg` (libjpeg-turbo's, found on PATH).
    pub fn from_name(name: &str) -> Result<Self, String> {
        match name {
            "zenjpeg" => Ok(Decoder::Zenjpeg),
            "djpeg" => {
                let (p, v) = encoders::find_flavor("djpeg", Family::LibjpegTurbo)
                    .ok_or("--decoder djpeg: no libjpeg-turbo `djpeg` on PATH")?;
                Ok(Decoder::Djpeg(p, v))
            }
            o => Err(format!("invalid --decoder '{o}' (zenjpeg, djpeg)")),
        }
    }

    fn describe(&self) -> String {
        match self {
            Decoder::Zenjpeg => "zenjpeg's decoder".into(),
            Decoder::Djpeg(_, v) => format!("libjpeg-turbo `djpeg` ({v})"),
        }
    }

    pub fn score(&self, reference: &EncodeInput<'_>, jpeg: &[u8]) -> Result<Metrics, String> {
        match self {
            Decoder::Zenjpeg => measure(reference, jpeg).map_err(|e| e.to_string()),
            Decoder::Djpeg(exe, _) => {
                let mut child = Command::new(exe)
                    .arg("-ppm")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|e| format!("djpeg: {e}"))?;
                let mut stdin = child.stdin.take().expect("piped stdin");
                let data = jpeg.to_vec();
                // Write on a thread while the output is drained (no pipe deadlock).
                let writer = std::thread::spawn(move || stdin.write_all(&data));
                let out = child.wait_with_output().map_err(|e| e.to_string())?;
                let _ = writer.join();
                if !out.status.success() {
                    return Err(format!(
                        "djpeg failed: {}",
                        String::from_utf8_lossy(&out.stderr)
                    ));
                }
                let img = encoders::read_ppm(&out.stdout[..])?;
                if (img.width, img.height) != (reference.width, reference.height) {
                    return Err("djpeg output has a different size".into());
                }
                let Samples::U16(v) = img.samples else {
                    unreachable!("read_ppm returns 16-bit samples")
                };
                // read_ppm scales 8-bit by 257; undo exactly.
                let pixels: Vec<u8> = v.iter().map(|&s| (s / 257) as u8).collect();
                measure_decoded(reference, &pixels).map_err(|e| e.to_string())
            }
        }
    }
}

/// Where the images come from: loaded one at a time, so a large corpus of
/// 24 MP photos never sits in memory at once.
pub enum Source {
    Synthetic {
        width: u32,
        height: u32,
        seeds: Vec<u64>,
    },
    Files(Vec<PathBuf>),
}

impl Source {
    pub fn len(&self) -> usize {
        match self {
            Source::Synthetic { seeds, .. } => seeds.len(),
            Source::Files(f) => f.len(),
        }
    }

    fn name(&self, i: usize) -> String {
        match self {
            Source::Synthetic { seeds, .. } => format!("synthetic seed {}", seeds[i]),
            Source::Files(f) => f[i].display().to_string(),
        }
    }

    /// Image `i` as encoder input (upright, 16-bit RGB); `None` for a
    /// non-RGB file (skipped).
    pub fn load(&self, i: usize) -> Result<Option<SynthImage>, String> {
        match self {
            Source::Synthetic {
                width,
                height,
                seeds,
            } => Ok(Some(photo_like(*width, *height, seeds[i]))),
            Source::Files(files) => {
                let p = &files[i];
                let bytes = std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()))?;
                let mut img = pixelpareto_core::decode::decode(&bytes)
                    .map_err(|e| format!("{}: {e}", p.display()))?;
                let o = img.orientation;
                pixelpareto_core::orientation::make_upright(&mut img, o);
                if img.channels != 3 {
                    return Ok(None);
                }
                let samples = match img.samples {
                    Samples::U16(v) => Samples::U16(v),
                    Samples::U8(v) => Samples::U16(v.iter().map(|&s| u16::from(s) * 257).collect()),
                };
                Ok(Some(SynthImage {
                    width: img.width,
                    height: img.height,
                    channels: 3,
                    samples,
                }))
            }
        }
    }
}

/// TIFF/PNG files under `dir` (recursively), sorted by path.
pub fn list_images(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).map_err(|e| format!("cannot read {}: {e}", d.display()))? {
            let e = e.map_err(|e| e.to_string())?;
            let p = e.path();
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.starts_with('.') {
                continue;
            }
            // Not following symlinked directories: no cycles.
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                stack.push(p);
            } else if pixelpareto_core::naming::is_input(name) {
                out.push(p);
            }
        }
    }
    out.sort();
    if out.is_empty() {
        return Err(format!("no TIFF/PNG images in {}", dir.display()));
    }
    Ok(out)
}

pub struct Options {
    pub qualities: Vec<u8>,
    /// Restrict the compared SSIMULACRA2 range.
    pub window: Option<(f64, f64)>,
    pub decoder: Decoder,
    pub chroma_only: bool,
}

/// One encode of one image.
#[derive(Debug, Clone)]
struct Sample {
    image: usize,
    encoder: String,
    quality: u8,
    bytes: usize,
    bpp: f64,
    metrics: Metrics,
    cost: Cost,
    megapixels: f64,
}

/// Removes the per-run temporary directory, even on error.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Result<Self, String> {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        let p =
            std::env::temp_dir().join(format!("pixelpareto-bench-{}-{nanos}", std::process::id()));
        // Private (0700 on Unix): it holds uncompressed copies of the photos.
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
            .create(&p)
            .map_err(|e| format!("{}: {e}", p.display()))?;
        Ok(Self(p))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn encoders_for(tools: &Toolset, chroma_only: bool) -> Vec<Encoder> {
    let mut out = Vec::new();
    for sub in [Sub::S444, Sub::S420] {
        for (base, family, exe, _) in &tools.tools {
            if chroma_only && base != DEFAULT_ZENJPEG {
                continue;
            }
            out.push(Encoder {
                base: base.clone(),
                family: *family,
                exe: exe.clone(),
                sub,
            });
        }
    }
    out
}

/// What the comparisons need to know about an encoder configuration.
#[derive(Debug, Clone, PartialEq)]
struct Variant {
    name: String,
    /// The name without the chroma suffix, e.g. "jpegli".
    base: String,
    sub: Sub,
    zen: bool,
}

impl Variant {
    /// From a recorded name such as "jpegli 4:2:0". Anything that is not
    /// jpegli, mozjpeg or libjpeg-turbo is a zenjpeg build.
    fn parse(name: &str) -> Option<Self> {
        let (base, sub) = name.rsplit_once(' ')?;
        let sub = match sub {
            "4:4:4" => Sub::S444,
            "4:2:0" => Sub::S420,
            _ => return None,
        };
        Some(Variant {
            name: name.to_string(),
            base: base.to_string(),
            sub,
            zen: !matches!(base, "jpegli" | "mozjpeg" | "libjpeg-turbo"),
        })
    }
}

/// (test, anchor) encoder names to compare: each zenjpeg configuration
/// against each external encoder and against the first (default) zenjpeg
/// configuration, and the other external encoders against libjpeg-turbo;
/// always at the same chroma subsampling. Chroma suite: each encoder's
/// 4:2:0 against its own 4:4:4.
fn comparisons(vs: &[Variant], chroma_only: bool) -> Vec<(String, String)> {
    if chroma_only {
        return vs
            .iter()
            .filter(|v| v.sub == Sub::S420)
            .filter_map(|v| {
                let full = vs.iter().find(|w| w.sub == Sub::S444 && w.base == v.base)?;
                Some((v.name.clone(), full.name.clone()))
            })
            .collect();
    }
    let mut out = Vec::new();
    for sub in [Sub::S444, Sub::S420] {
        let zen: Vec<&Variant> = vs.iter().filter(|v| v.sub == sub && v.zen).collect();
        let ext: Vec<&Variant> = vs.iter().filter(|v| v.sub == sub && !v.zen).collect();
        for z in &zen {
            for x in &ext {
                out.push((z.name.clone(), x.name.clone()));
            }
        }
        if let Some(default) = zen.first() {
            for z in zen.iter().skip(1) {
                out.push((z.name.clone(), default.name.clone()));
            }
        }
        if let Some(turbo) = ext.iter().find(|v| v.base == "libjpeg-turbo") {
            for x in ext.iter().filter(|v| v.base != "libjpeg-turbo") {
                out.push((x.name.clone(), turbo.name.clone()));
            }
        }
    }
    out
}

fn csv_opt<T: std::fmt::Display>(v: Option<T>) -> String {
    v.map(|v| v.to_string()).unwrap_or_default()
}

pub fn run(
    source: &Source,
    tools: &Toolset,
    timer: Timer,
    opts: &Options,
    corpus_label: &str,
    out_dir: &Path,
) -> Result<String, String> {
    let encs = encoders_for(tools, opts.chroma_only);
    let tmp = TempDir::new()?;
    let (p16, p8, pj) = (
        tmp.0.join("source16.ppm"),
        tmp.0.join("source8.ppm"),
        tmp.0.join("out.jpg"),
    );
    let mut samples: Vec<Sample> = Vec::new();
    let mut images_csv = String::from("image,file,width,height\n");
    let mut used = 0usize;
    let mut skipped_images = 0usize;
    for i in 0..source.len() {
        let img = match source.load(i) {
            Ok(Some(img)) => img,
            // One unreadable or non-RGB file must not end a long run.
            other => {
                skipped_images += 1;
                let why = other.err().unwrap_or_else(|| "not RGB".into());
                eprintln!("pareto: image {i} skipped: {why}");
                continue;
            }
        };
        used += 1;
        let _ = writeln!(
            images_csv,
            "{i},\"{}\",{},{}",
            source.name(i).replace('"', "\"\""),
            img.width,
            img.height
        );
        let mp = f64::from(img.width) * f64::from(img.height) / 1e6;
        encoders::write_ppm(&img, 16, &p16)?;
        if encs.iter().any(|e| e.input_bits() == 8) {
            encoders::write_ppm(&img, 8, &p8)?;
        }
        let reference = super::input(&img);
        for e in &encs {
            let input = if e.input_bits() == 16 { &p16 } else { &p8 };
            for &q in &opts.qualities {
                let (jpeg, cost) = encoders::run(e, q, input, &pj, timer)?;
                let metrics = opts.decoder.score(&reference, &jpeg)?;
                samples.push(Sample {
                    image: i,
                    encoder: e.name(),
                    quality: q,
                    bytes: jpeg.len(),
                    bpp: jpeg.len() as f64 * 8.0 / (mp * 1e6),
                    metrics,
                    cost,
                    megapixels: mp,
                });
            }
            eprintln!(
                "pareto: image {}/{}: {} done",
                i + 1,
                source.len(),
                e.name()
            );
        }
        // Saved after every image, so a failure late in a long run keeps the
        // measurements for `--points` (images.csv names the inputs: local only).
        write(out_dir, "points.csv", &points_csv(&samples))?;
        write(out_dir, "images.csv", &images_csv)?;
    }
    drop(tmp);
    if used == 0 {
        return Err("no RGB images to benchmark".into());
    }

    let mut intro = format!(
        "Corpus: {corpus_label}; {used} image(s) used{}.\n\
         Qualities: {:?}. Scores: SSIMULACRA2 against the 16-bit source, decoded with {}.\n\n\
         Encoders:\n\n",
        if skipped_images > 0 {
            format!(", {skipped_images} unreadable or non-RGB skipped")
        } else {
            String::new()
        },
        opts.qualities,
        opts.decoder.describe(),
    );
    for (base, _, _, version) in &tools.tools {
        if opts.chroma_only && base != DEFAULT_ZENJPEG {
            continue;
        }
        let _ = writeln!(intro, "- {base}: {version}");
    }
    for s in tools.skipped.iter().filter(|_| !opts.chroma_only) {
        let _ = writeln!(intro, "- skipped: {s}");
    }
    let variants: Vec<Variant> = encs
        .iter()
        .filter_map(|e| Variant::parse(&e.name()))
        .collect();
    analyze(&samples, &variants, opts, &intro, timer.describe(), out_dir)
}

/// Re-analyze a `points.csv` written by an earlier run (e.g. with another
/// `--range`), without encoding anything.
pub fn reanalyze(points: &Path, opts: &Options, out_dir: &Path) -> Result<String, String> {
    let text = std::fs::read_to_string(points).map_err(|e| format!("{}: {e}", points.display()))?;
    let samples = parse_points(&text)?;
    let mut variants: Vec<Variant> = Vec::new();
    for s in &samples {
        if !variants.iter().any(|v| v.name == s.encoder) {
            variants.push(
                Variant::parse(&s.encoder)
                    .ok_or_else(|| format!("unknown encoder name '{}'", s.encoder))?,
            );
        }
    }
    let images = unique(samples.iter().map(|s| s.image));
    let qualities = unique(samples.iter().map(|s| s.quality));
    let intro = format!(
        "Corpus: {} image(s), re-analyzed from a saved points.csv. Qualities: {qualities:?}.\n\n\
         Encoders: {}.\n",
        images.len(),
        variants
            .iter()
            .map(|v| v.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    );
    analyze(
        &samples,
        &variants,
        opts,
        &intro,
        "as recorded in points.csv",
        out_dir,
    )
}

const POINTS_HEADER: &str =
    "image,encoder,quality,bytes,bpp,ssimulacra2,psnr,wall_s,cpu_s,peak_rss_bytes";

fn points_csv(samples: &[Sample]) -> String {
    let mut csv = format!("{POINTS_HEADER}\n");
    for s in samples {
        let _ = writeln!(
            csv,
            "{},{},{},{},{:.5},{:.3},{:.3},{:.4},{},{}",
            s.image,
            s.encoder,
            s.quality,
            s.bytes,
            s.bpp,
            s.metrics.ssimulacra2,
            s.metrics.psnr,
            s.cost.wall_s,
            csv_opt(s.cost.cpu_s),
            csv_opt(s.cost.peak_rss)
        );
    }
    csv
}

fn parse_points(text: &str) -> Result<Vec<Sample>, String> {
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some(POINTS_HEADER) {
        return Err("not a points.csv from `pixelpareto bench` (unexpected header)".into());
    }
    let mut out = Vec::new();
    for (n, line) in lines.enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let bad = || format!("points.csv line {}: cannot parse '{line}'", n + 2);
        let f: Vec<&str> = line.split(',').collect();
        if f.len() != 10 {
            return Err(bad());
        }
        let num = |i: usize| match f[i].trim().parse::<f64>() {
            Ok(v) if v.is_finite() => Ok(v),
            _ => Err(bad()),
        };
        let opt = |i: usize| -> Result<Option<f64>, String> {
            if f[i].trim().is_empty() {
                Ok(None)
            } else {
                num(i).map(Some)
            }
        };
        let (bytes, bpp) = (f[3].parse::<usize>().map_err(|_| bad())?, num(4)?);
        let megapixels = bytes as f64 * 8.0 / bpp / 1e6;
        // At least one pixel, and finite.
        if bytes == 0 || bpp <= 0.0 || !(megapixels >= 1e-6 && megapixels.is_finite()) {
            return Err(bad());
        }
        out.push(Sample {
            image: f[0].parse().map_err(|_| bad())?,
            encoder: f[1].to_string(),
            quality: f[2].parse().map_err(|_| bad())?,
            bytes,
            bpp,
            metrics: Metrics {
                ssimulacra2: num(5)?,
                psnr: num(6)?,
            },
            cost: Cost {
                wall_s: num(7)?,
                cpu_s: opt(8)?,
                peak_rss: match f[9].trim() {
                    "" => None,
                    v => Some(v.parse().map_err(|_| bad())?),
                },
            },
            megapixels,
        });
    }
    if out.is_empty() {
        return Err("points.csv has no measurements".into());
    }
    Ok(out)
}

/// Per-image BD-rates, their summary and the cost table.
fn analyze(
    samples: &[Sample],
    variants: &[Variant],
    opts: &Options,
    intro: &str,
    cost_source: &str,
    out_dir: &Path,
) -> Result<String, String> {
    let pairs = comparisons(variants, opts.chroma_only);
    let images = unique(samples.iter().map(|s| s.image));
    let curve = |image: usize, encoder: &str| -> Vec<RdPoint> {
        samples
            .iter()
            .filter(|s| s.image == image && s.encoder == encoder)
            .map(|s| RdPoint {
                rate: s.bpp,
                score: s.metrics.ssimulacra2,
            })
            .collect()
    };
    let mut bd_csv = String::from("image,test,anchor,bd_rate_percent,score_lo,score_hi\n");
    let mut rows = Vec::new();
    for (test, anchor) in &pairs {
        let mut values = Vec::new();
        let (mut los, mut his) = (Vec::new(), Vec::new());
        let mut excluded = 0usize;
        for &i in &images {
            match bdrate::bd_rate(&curve(i, test), &curve(i, anchor), opts.window, MIN_OVERLAP) {
                Some(r) => {
                    let _ = writeln!(
                        bd_csv,
                        "{i},{test},{anchor},{:.3},{:.2},{:.2}",
                        r.percent, r.lo, r.hi
                    );
                    values.push(r.percent);
                    los.push(r.lo);
                    his.push(r.hi);
                }
                None => excluded += 1,
            }
        }
        let summary = bdrate::summarize(&values, RESAMPLES, 0x5EED);
        let range = bdrate::median(los).zip(bdrate::median(his));
        rows.push((test.clone(), anchor.clone(), summary, excluded, range));
    }
    write(out_dir, "bdrate.csv", &bd_csv)?;

    // Report (no file names: safe to share for a private corpus).
    let mut out = format!(
        "## Size at equal SSIMULACRA2, per image (BD-rate)\n\n{intro}\n\
         BD-rate per image: log-bitrate interpolated linearly in SSIMULACRA2 over the score range \
         both encoders cover{} (at least {} SSIMULACRA2 points), then aggregated over images. \
         Negative = the first encoder needs fewer bytes. CIs: percentile bootstrap, {} resamples.\n",
        match opts.window {
            Some((a, b)) => format!(", restricted to {a}–{b}"),
            None => String::new(),
        },
        MIN_OVERLAP,
        RESAMPLES,
    );
    out.push_str(
        "\n| test vs anchor | images | median | mean | P10 | P90 | median 95% CI | mean 95% CI | wins | losses | worst | median range |\n\
         |---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n",
    );
    for (test, anchor, summary, excluded, range) in &rows {
        let Some(s) = summary else {
            let _ = writeln!(
                out,
                "| {test} vs {anchor} | 0 ({excluded} without overlap) | | | | | | | | | | |"
            );
            continue;
        };
        let pct = |v: f64| format!("{v:+.1}%");
        let share = |k: usize| format!("{:.0}%", k as f64 * 100.0 / s.n as f64);
        let _ = writeln!(
            out,
            "| {test} vs {anchor} | {}{} | {} | {} | {} | {} | {} … {} | {} … {} | {} | {} | {} | {} |",
            s.n,
            if *excluded > 0 {
                format!(" (+{excluded} excl.)")
            } else {
                String::new()
            },
            pct(s.median),
            pct(s.mean),
            pct(s.p10),
            pct(s.p90),
            pct(s.median_ci.0),
            pct(s.median_ci.1),
            pct(s.mean_ci.0),
            pct(s.mean_ci.1),
            share(s.wins),
            share(s.losses),
            pct(s.worst),
            range
                .map(|(a, b)| format!("{a:.0}–{b:.0}"))
                .unwrap_or_default(),
        );
    }

    // Cost per encoder.
    let _ = write!(
        out,
        "\n### Encode cost (each encoder as its own process, incl. reading its PPM input)\n\n\
         CPU time and peak memory: {}. Medians over all encodes of the sweep.\n\n\
         | encoder | encodes | wall ms/MP | CPU ms/MP | peak RSS (median) | peak RSS (max) |\n\
         |---|---:|---:|---:|---:|---:|\n",
        cost_source
    );
    for v in variants {
        let mine: Vec<&Sample> = samples.iter().filter(|s| s.encoder == v.name).collect();
        let wall = bdrate::median(
            mine.iter()
                .map(|s| s.cost.wall_s * 1e3 / s.megapixels)
                .collect(),
        );
        let cpu = bdrate::median(
            mine.iter()
                .filter_map(|s| s.cost.cpu_s.map(|c| c * 1e3 / s.megapixels))
                .collect(),
        );
        let rss: Vec<f64> = mine
            .iter()
            .filter_map(|s| s.cost.peak_rss.map(|r| r as f64 / 1e6))
            .collect();
        let rss_max = rss.iter().copied().reduce(f64::max);
        let f =
            |v: Option<f64>, unit: &str| v.map(|v| format!("{v:.0}{unit}")).unwrap_or("–".into());
        let _ = writeln!(
            out,
            "| {} | {} | {} | {} | {} | {} |",
            v.name,
            mine.len(),
            f(wall, ""),
            f(cpu, ""),
            f(bdrate::median(rss), " MB"),
            f(rss_max, " MB"),
        );
    }
    out.push('\n');
    Ok(out)
}

fn unique<T: Ord>(v: impl Iterator<Item = T>) -> Vec<T> {
    let mut v: Vec<T> = v.collect();
    v.sort_unstable();
    v.dedup();
    v
}

fn write(dir: &Path, name: &str, data: &str) -> Result<(), String> {
    std::fs::write(dir.join(name), data).map_err(|e| format!("{name}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pixelpareto_core::settings::Effort;

    fn toolset(with_ext: bool) -> Toolset {
        let mut tools = vec![
            (
                "zenjpeg balanced".to_string(),
                Family::Zenjpeg(Effort::Balanced),
                PathBuf::from("me"),
                String::new(),
            ),
            (
                "zenjpeg fast".to_string(),
                Family::Zenjpeg(Effort::Fast),
                PathBuf::from("me"),
                String::new(),
            ),
        ];
        if with_ext {
            for (b, f) in [
                ("jpegli", Family::Jpegli),
                ("mozjpeg", Family::Mozjpeg),
                ("libjpeg-turbo", Family::LibjpegTurbo),
            ] {
                tools.push((b.into(), f, PathBuf::from(b), String::new()));
            }
        }
        Toolset {
            tools,
            skipped: Vec::new(),
        }
    }

    fn vars(encs: &[Encoder]) -> Vec<Variant> {
        encs.iter()
            .filter_map(|e| Variant::parse(&e.name()))
            .collect()
    }

    #[test]
    fn parses_recorded_names() {
        let alt = Variant::parse("SIMD fork balanced 4:2:0").unwrap();
        assert!(alt.zen && alt.sub == Sub::S420);
        assert!(Variant::parse("jpegli 4:2:2").is_none());
        assert!(Variant::parse("jpegli").is_none());
    }

    #[test]
    fn points_csv_round_trip() {
        let mk = |image, encoder: &str, q, bytes, cpu, rss| Sample {
            image,
            encoder: encoder.into(),
            quality: q,
            bytes,
            bpp: bytes as f64 * 8.0 / 2e6,
            metrics: Metrics {
                psnr: 40.123,
                ssimulacra2: 85.5,
            },
            cost: Cost {
                wall_s: 0.25,
                cpu_s: cpu,
                peak_rss: rss,
            },
            megapixels: 2.0,
        };
        let samples = vec![
            mk(
                0,
                "zenjpeg balanced 4:4:4",
                90,
                250_000,
                Some(0.2),
                Some(30_000_000),
            ),
            mk(3, "libjpeg-turbo 4:2:0", 70, 120_000, None, None),
        ];
        let back = parse_points(&points_csv(&samples)).unwrap();
        assert_eq!(back.len(), 2);
        for (a, b) in samples.iter().zip(&back) {
            assert_eq!(
                (a.image, &a.encoder, a.quality, a.bytes),
                (b.image, &b.encoder, b.quality, b.bytes)
            );
            assert!((a.bpp - b.bpp).abs() < 1e-5 && (a.megapixels - b.megapixels).abs() < 1e-4);
            assert_eq!(a.metrics, b.metrics);
            assert_eq!(
                (a.cost.cpu_s, a.cost.peak_rss),
                (b.cost.cpu_s, b.cost.peak_rss)
            );
        }
        assert!(parse_points("image,foo\n").is_err());
        assert!(parse_points(&format!("{POINTS_HEADER}\n")).is_err());
        assert!(parse_points(&format!("{POINTS_HEADER}\n1,x,90\n")).is_err());
        for line in [
            "0,jpegli 4:4:4,90,1000,0.5,NaN,40,0.1,,",
            "0,jpegli 4:4:4,90,1000,0.5,inf,40,0.1,,",
            "0,jpegli 4:4:4,90,1000,0.5,80,40,0.1,NaN,",
            "0,jpegli 4:4:4,90,0,0.5,80,40,0.1,,",
            "0,jpegli 4:4:4,90,9,1e-320,80,40,0.1,,",
            "0,jpegli 4:4:4,90,1,1e308,80,40,0.1,,",
        ] {
            let csv = format!("{POINTS_HEADER}\n{line}\n");
            assert!(parse_points(&csv).is_err(), "{line}");
        }
    }

    #[test]
    fn compares_only_at_the_same_chroma_subsampling() {
        let encs = encoders_for(&toolset(true), false);
        assert_eq!(encs.len(), 10);
        let pairs = comparisons(&vars(&encs), false);
        for (a, b) in &pairs {
            assert_eq!(a[a.len() - 5..], b[b.len() - 5..], "{a} vs {b}");
        }
        let has = |a: &str, b: &str| pairs.iter().any(|(x, y)| x == a && y == b);
        assert!(has("zenjpeg balanced 4:4:4", "jpegli 4:4:4"));
        assert!(has("zenjpeg fast 4:2:0", "mozjpeg 4:2:0"));
        assert!(has("zenjpeg fast 4:4:4", "zenjpeg balanced 4:4:4"));
        assert!(has("jpegli 4:2:0", "libjpeg-turbo 4:2:0"));
        assert!(!has("libjpeg-turbo 4:4:4", "jpegli 4:4:4"));
        // 2 zen × 3 ext + 1 zen-vs-zen + 2 ext-vs-turbo, per chroma.
        assert_eq!(pairs.len(), 18);
    }

    #[test]
    fn missing_tools_reduce_the_comparisons() {
        let encs = encoders_for(&toolset(false), false);
        assert_eq!(comparisons(&vars(&encs), false).len(), 2);
    }

    #[test]
    fn chroma_pairs_do_not_depend_on_order() {
        let mut v = vars(&encoders_for(&toolset(true), false));
        v.reverse();
        let pairs = comparisons(&v, true);
        assert_eq!(pairs.len(), 5);
        for (a, b) in &pairs {
            assert!(a.ends_with("4:2:0") && b.ends_with("4:4:4"), "{a} vs {b}");
            assert_eq!(a[..a.len() - 6], b[..b.len() - 6]);
        }
    }

    #[test]
    fn chroma_suite_compares_420_against_444() {
        let encs = encoders_for(&toolset(true), true);
        let names: Vec<String> = encs.iter().map(Encoder::name).collect();
        assert_eq!(names, ["zenjpeg balanced 4:4:4", "zenjpeg balanced 4:2:0"]);
        assert_eq!(
            comparisons(&vars(&encs), true),
            [(
                "zenjpeg balanced 4:2:0".to_string(),
                "zenjpeg balanced 4:4:4".to_string()
            )]
        );
    }
}
