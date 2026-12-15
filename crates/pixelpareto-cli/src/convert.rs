//! `pixelpareto convert`: batch conversion next to the originals.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use pixelpareto_core::naming::{self, ExistingPolicy, Planned};
use pixelpareto_core::settings::{Chroma, ColorHandling, Effort, Measure, Progressive, Settings};

use crate::args::Args;

struct Job {
    dir: PathBuf,
    plan: Planned,
}

#[derive(serde::Serialize)]
struct Outcome {
    input: String,
    output: String,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    report: Option<pixelpareto_core::ConversionReport>,
}

pub fn parse_settings(a: &mut Args) -> Result<Settings, String> {
    let mut s = match a.value(&["--settings"])? {
        Some(path) => {
            let json = fs::read_to_string(&path).map_err(|e| format!("cannot read {path}: {e}"))?;
            Settings::from_json(&json).map_err(|e| e.to_string())?
        }
        None => Settings::default(),
    };
    if let Some(q) = a.parsed::<f32>(&["-q", "--quality"])? {
        s.quality = q;
    }
    if let Some(c) = a.value(&["--chroma"])? {
        s.chroma = match c.as_str() {
            "auto" => Chroma::Auto,
            "444" => Chroma::S444,
            "422" => Chroma::S422,
            "420" => Chroma::S420,
            _ => return Err(format!("invalid --chroma '{c}'")),
        };
    }
    if let Some(p) = a.value(&["--progressive"])? {
        s.progressive = match p.as_str() {
            "search" => Progressive::Search,
            "standard" => Progressive::Standard,
            "sequential" => Progressive::Sequential,
            _ => return Err(format!("invalid --progressive '{p}'")),
        };
    }
    if let Some(e) = a.value(&["--effort"])? {
        s.effort = match e.as_str() {
            "fast" => Effort::Fast,
            "balanced" => Effort::Balanced,
            "max" => Effort::Max,
            _ => return Err(format!("invalid --effort '{e}'")),
        };
    }
    if a.flag(&["--no-aq"]) {
        s.adaptive_quantization = false;
    }
    if a.flag(&["--to-srgb"]) {
        s.color = ColorHandling::ConvertToSrgb;
    }
    if let Some(t) = a.parsed::<f32>(&["--target"])? {
        s.target_ssimulacra2 = Some(t);
    }
    if a.flag(&["--measure"]) {
        s.measure = Measure::Full;
    }
    if a.flag(&["--keep-location"]) {
        s.metadata.location = true;
    }
    s.validate().map_err(|e| e.to_string())?;
    Ok(s)
}

fn list_dir(dir: &Path) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for e in fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))? {
        let e = e.map_err(|e| e.to_string())?;
        if let Some(n) = e.file_name().to_str() {
            names.push(n.to_string());
        } else {
            eprintln!("warning: skipping non-UTF-8 file name in {}", dir.display());
        }
    }
    Ok(names)
}

fn subdirs(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    out.push(dir.to_path_buf());
    let mut children: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| format!("cannot read {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.path())
        .collect();
    children.sort();
    for c in children {
        subdirs(&c, out)?;
    }
    Ok(())
}

/// Write `bytes` as `dir/output` without ever leaving a partial or
/// clobbering a file that appeared meanwhile (unless replacing).
pub fn write_atomic(dir: &Path, output: &str, bytes: &[u8], replace: bool) -> std::io::Result<()> {
    let partial = dir.join(naming::partial_name(output));
    let target = dir.join(output);
    let result = (|| {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&partial)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        if replace {
            fs::rename(&partial, &target)
        } else {
            // hard_link fails if the target exists: an atomic no-clobber publish.
            match fs::hard_link(&partial, &target) {
                Ok(()) => fs::remove_file(&partial),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e),
                Err(_) if !target.exists() => fs::rename(&partial, &target),
                Err(e) => Err(e),
            }
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

pub fn run(argv: Vec<String>) -> Result<ExitCode, String> {
    let mut a = Args::new(argv);
    let settings = parse_settings(&mut a)?;
    let policy = match a.value(&["--existing"])?.as_deref() {
        None | Some("skip") => ExistingPolicy::Skip,
        Some("keep-both") => ExistingPolicy::KeepBoth,
        Some("replace") => ExistingPolicy::Replace,
        Some(o) => return Err(format!("invalid --existing '{o}'")),
    };
    let recursive = a.flag(&["-r", "--recursive"]);
    let dry_run = a.flag(&["--dry-run"]);
    let report_path = a.value(&["--report"])?;
    let default_jobs = std::thread::available_parallelism()
        .map_or(4, |n| n.get())
        .min(8);
    let jobs_n: usize = a.parsed(&["-j", "--jobs"])?.unwrap_or(default_jobs).max(1);
    let targets = a.positionals()?;
    if targets.is_empty() {
        return Err("give at least one directory or file".into());
    }

    // Plan per directory.
    let mut jobs = Vec::new();
    for t in &targets {
        let path = PathBuf::from(t);
        let (dirs, only): (Vec<PathBuf>, Option<String>) = if path.is_dir() {
            let mut d = Vec::new();
            if recursive {
                subdirs(&path, &mut d)?
            } else {
                d.push(path.clone())
            }
            (d, None)
        } else if path.is_file() {
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."))
                .to_path_buf();
            (
                vec![parent],
                path.file_name().map(|n| n.to_string_lossy().to_string()),
            )
        } else {
            return Err(format!("{t}: no such file or directory"));
        };
        for dir in dirs {
            let names = list_dir(&dir)?;
            if !dry_run {
                for n in names.iter().filter(|n| naming::is_partial(n)) {
                    let _ = fs::remove_file(dir.join(n));
                }
            }
            for p in naming::plan(&names, policy) {
                if only.as_deref().is_none_or(|o| o == p.input()) {
                    jobs.push(Job {
                        dir: dir.clone(),
                        plan: p,
                    });
                }
            }
        }
    }

    let to_do = jobs
        .iter()
        .filter(|j| !matches!(j.plan, Planned::Skip { .. }))
        .count();
    eprintln!(
        "{} input file(s): {} to convert, {} already converted (skipped); {} parallel job(s)",
        jobs.len(),
        to_do,
        jobs.len() - to_do,
        jobs_n
    );
    if dry_run {
        for j in &jobs {
            let (verb, i, o) = match &j.plan {
                Planned::Write { input, output } => ("write  ", input, output),
                Planned::Replace { input, output } => ("replace", input, output),
                Planned::Skip { input, output } => ("skip   ", input, output),
            };
            println!("{verb} {} -> {o}", j.dir.join(i).display());
        }
        return Ok(ExitCode::SUCCESS);
    }

    let start = Instant::now();
    let next = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let outcomes: Mutex<Vec<Outcome>> = Mutex::new(Vec::new());
    let totals = Mutex::new((0u64, 0u64, 0u64)); // input bytes, output bytes, megapixels*1e6

    std::thread::scope(|scope| {
        for _ in 0..jobs_n.min(jobs.len().max(1)) {
            scope.spawn(|| {
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(job) = jobs.get(i) else { break };
                    let outcome = process(job, &settings, &totals);
                    let n = done.fetch_add(1, Ordering::Relaxed) + 1;
                    print_line(n, jobs.len(), job, &outcome);
                    outcomes.lock().unwrap().push(outcome);
                }
            });
        }
    });

    let outcomes = outcomes.into_inner().unwrap();
    let failed = outcomes.iter().filter(|o| o.status == "failed").count();
    let converted = outcomes.iter().filter(|o| o.status == "converted").count();
    let (inb, outb, px) = *totals.lock().unwrap();
    let secs = start.elapsed().as_secs_f64();
    eprintln!(
        "\nconverted {converted}, skipped {}, failed {failed} in {secs:.1} s ({:.1} MP/s); {:.1} MB → {:.1} MB",
        outcomes.len() - converted - failed,
        px as f64 / 1e6 / secs.max(1e-9),
        inb as f64 / 1e6,
        outb as f64 / 1e6,
    );
    if let Some(p) = report_path {
        let json = serde_json::to_string_pretty(&outcomes).map_err(|e| e.to_string())?;
        fs::write(&p, json).map_err(|e| format!("cannot write report {p}: {e}"))?;
    }
    Ok(if failed > 0 {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    })
}

fn process(job: &Job, settings: &Settings, totals: &Mutex<(u64, u64, u64)>) -> Outcome {
    let (input, output, replace) = match &job.plan {
        Planned::Skip { input, output } => {
            return Outcome {
                input: input.clone(),
                output: output.clone(),
                status: "skipped",
                error: None,
                report: None,
            };
        }
        Planned::Write { input, output } => (input, output, false),
        Planned::Replace { input, output } => (input, output, true),
    };
    let fail = |e: String| Outcome {
        input: input.clone(),
        output: output.clone(),
        status: "failed",
        error: Some(e),
        report: None,
    };
    let bytes = match fs::read(job.dir.join(input)) {
        Ok(b) => b,
        Err(e) => return fail(format!("cannot read: {e}")),
    };
    let conv = match pixelpareto_core::convert(&bytes, settings) {
        Ok(c) => c,
        Err(e) => return fail(format!("[{}] {e}", e.code())),
    };
    if let Err(e) = write_atomic(&job.dir, output, &conv.jpeg, replace) {
        return fail(format!("cannot write {output}: {e}"));
    }
    let mut t = totals.lock().unwrap();
    t.0 += bytes.len() as u64;
    t.1 += conv.jpeg.len() as u64;
    t.2 += u64::from(conv.report.output.width) * u64::from(conv.report.output.height);
    Outcome {
        input: input.clone(),
        output: output.clone(),
        status: "converted",
        error: None,
        report: Some(conv.report),
    }
}

fn print_line(n: usize, total: usize, job: &Job, o: &Outcome) {
    let path = job.dir.join(&o.input);
    match (&o.report, &o.error) {
        (Some(r), _) => {
            let m = r
                .metrics
                .map(|m| format!("  ssimulacra2 {:.1}  psnr {:.1} dB", m.ssimulacra2, m.psnr))
                .unwrap_or_default();
            println!(
                "[{n}/{total}] {} → {}  {:.1} MB → {:.2} MB  {:.0} ms{m}",
                path.display(),
                o.output,
                r.input.bytes as f64 / 1e6,
                r.output.bytes as f64 / 1e6,
                r.timings_ms.decode
                    + r.timings_ms.color
                    + r.timings_ms.encode
                    + r.timings_ms.metadata
                    + r.timings_ms.measure,
            );
            for w in &r.warnings {
                println!("      warning: {w}");
            }
        }
        (None, Some(e)) => println!("[{n}/{total}] {} FAILED: {e}", path.display()),
        (None, None) => println!(
            "[{n}/{total}] {} skipped ({} exists)",
            path.display(),
            o.output
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pp-cli-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn atomic_write_never_clobbers() {
        let d = tmp("atomic");
        write_atomic(&d, "a.jpg", b"first", false).unwrap();
        let e = write_atomic(&d, "a.jpg", b"second", false).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(d.join("a.jpg")).unwrap(), b"first");
        write_atomic(&d, "a.jpg", b"third", true).unwrap();
        assert_eq!(fs::read(d.join("a.jpg")).unwrap(), b"third");
        // No partial files left behind.
        let names = list_dir(&d).unwrap();
        assert_eq!(names, vec!["a.jpg"]);
        fs::remove_dir_all(&d).unwrap();
    }
}
