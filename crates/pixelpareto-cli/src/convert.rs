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
    /// Replaces a 0-byte leftover (not a user-requested replace).
    leftover: bool,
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

/// File names and subdirectory names of a directory.
fn list_dir_split(dir: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    for e in fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))? {
        let e = e.map_err(|e| e.to_string())?;
        let Some(n) = e.file_name().to_str().map(str::to_string) else {
            eprintln!("warning: skipping non-UTF-8 file name in {}", dir.display());
            continue;
        };
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            dirs.push(n);
        } else {
            files.push(n);
        }
    }
    Ok((files, dirs))
}

#[cfg(test)]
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

/// The directory entry an explicit file argument names: the entry with
/// exactly that name, else (the spelling differs in case or Unicode
/// normalization on a case-insensitive file system) the only input with the
/// same collision key. On a case-sensitive file system `A.tif` and `a.tif`
/// are different files, so a key match must be unambiguous.
fn explicit_entry(names: &[String], given: &str) -> Result<String, &'static str> {
    if names.iter().any(|n| n == given) {
        return Ok(given.to_string());
    }
    let mut by_key = names
        .iter()
        .filter(|n| naming::is_input(n) && naming::key(n) == naming::key(given));
    match (by_key.next(), by_key.next()) {
        (Some(one), None) => Ok(one.clone()),
        (None, _) => Err("not found"),
        (Some(_), Some(_)) => Err("ambiguous (several files differ only in case)"),
    }
}

/// A same-directory temporary name unique to this writer (process + counter),
/// so concurrent runs never share or delete each other's partial files.
fn unique_partial(output: &str) -> String {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    // Keep the temporary name within common 255-byte name limits even when
    // the output name itself is long (same idea as the web app).
    let base = if output.len() > 200 {
        let h = output.bytes().fold(0xcbf2_9ce4_8422_2325u64, |a, b| {
            (a ^ u64::from(b)).wrapping_mul(0x100_0000_01b3)
        });
        format!("pp-{h:016x}.jpg")
    } else {
        output.to_string()
    };
    naming::partial_name(&base, &std::process::id().to_string(), n)
}

/// Partial files older than this are leftovers of an interrupted run.
const STALE_PARTIAL: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// Write `bytes` as `dir/output` without ever leaving a partial file or
/// clobbering a file that appeared meanwhile (unless `replace`).
pub fn write_atomic(dir: &Path, output: &str, bytes: &[u8], replace: bool) -> std::io::Result<()> {
    let partial = dir.join(unique_partial(output));
    let target = dir.join(output);
    // Only a file this call created may be removed on failure.
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial)?;
    let written = f.write_all(bytes).and_then(|()| f.sync_all());
    // Close before publishing: Windows cannot rename or delete a file that
    // is still open without shared-delete access.
    drop(f);
    let result = written.and_then(|()| publish(&partial, &target, replace));
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

/// Move the complete `partial` to `target`; without `replace`, never
/// replaces an existing file.
fn publish(partial: &Path, target: &Path, replace: bool) -> std::io::Result<()> {
    if replace {
        return fs::rename(partial, target);
    }
    // hard_link fails if the target exists: an atomic no-clobber publish.
    match fs::hard_link(partial, target) {
        Ok(()) => fs::remove_file(partial),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e),
        Err(_) => {
            // No hard links on this file system (e.g. exFAT): reserve the
            // name exclusively, then move the complete file over our own
            // reservation. Never replaces someone else's file.
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)?;
            fs::rename(partial, target).inspect_err(|_| {
                // Our own empty reservation must not stay behind.
                let _ = fs::remove_file(target);
            })
        }
    }
}

/// Delete our partial files left over by an interrupted run (old enough not
/// to belong to a run in progress).
fn remove_stale_partials(dir: &Path, names: &[String]) {
    for n in names.iter().filter(|n| naming::is_partial(n)) {
        let path = dir.join(n);
        let old = fs::symlink_metadata(&path)
            .ok()
            .filter(|m| m.is_file())
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > STALE_PARTIAL);
        if old {
            let _ = fs::remove_file(path);
        }
    }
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
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            if !naming::is_input(&name) {
                return Err(format!("{t}: not a TIFF or PNG file"));
            }
            (vec![parent], Some(name))
        } else {
            return Err(format!("{t}: no such file or directory"));
        };
        for dir in dirs {
            let (names, subdirs) = list_dir_split(&dir)?;
            if !dry_run && only.is_none() {
                remove_stale_partials(&dir, &names);
            }
            let only = match &only {
                None => None,
                Some(o) => Some(
                    explicit_entry(&names, o)
                        .map_err(|e| format!("{o}: {e} in {}", dir.display()))?,
                ),
            };
            let mut matched = false;
            for mut p in naming::plan_with_dirs(&names, &subdirs, policy) {
                let mut leftover = false;
                // A 0-byte JPEG is an interrupted write (e.g. a reservation on
                // a file system without hard links), not a converted photo.
                if let Planned::Skip { input, output } = &p
                    && fs::symlink_metadata(dir.join(output))
                        .is_ok_and(|m| m.is_file() && m.len() == 0)
                {
                    eprintln!(
                        "note: {} is empty (interrupted run); it will be replaced",
                        dir.join(output).display()
                    );
                    p = Planned::Replace {
                        input: input.clone(),
                        output: output.clone(),
                    };
                    leftover = true;
                }
                if only.as_deref().is_none_or(|o| o == p.input()) {
                    matched = true;
                    // The same input named twice (or via file and directory)
                    // is converted once. Inputs are directory entries, so they
                    // are compared exactly, never by collision key.
                    let dup = jobs
                        .iter()
                        .any(|j: &Job| j.plan.input() == p.input() && same_dir(&j.dir, &dir));
                    if !dup {
                        jobs.push(Job {
                            dir: dir.clone(),
                            plan: p,
                            leftover,
                        });
                    }
                }
            }
            if let Some(o) = &only
                && !matched
            {
                return Err(format!("{o}: not found in {}", dir.display()));
            }
        }
    }

    // The report must never replace an existing file (it could be a source
    // or an output) and must not coincide with a planned output.
    if let Some(p) = &report_path {
        let path = Path::new(p);
        if fs::symlink_metadata(path).is_ok() {
            return Err(format!("--report {p}: file exists; choose a new file name"));
        }
        let name = path
            .file_name()
            .map(|n| naming::key(&n.to_string_lossy()))
            .unwrap_or_default();
        let parent = path
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        if jobs
            .iter()
            .any(|j| naming::key(j.plan.output()) == name && same_dir(&j.dir, parent))
        {
            return Err(format!("--report {p}: collides with an output JPEG"));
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
        let path = Path::new(&p);
        let dir = path
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        // No-clobber publish: fails if the path appeared during the run.
        write_atomic(dir, &name, json.as_bytes(), false)
            .map_err(|e| format!("cannot write report {p}: {e}"))?;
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
    let bytes = match read_input(&job.dir.join(input)) {
        Ok(b) => b,
        Err(e) => return fail(e),
    };
    let input_len = bytes.len();
    let mut hooks = pixelpareto_core::pipeline::NativeHooks::default();
    // A bug in a dependency must fail this file, not the whole batch.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        pixelpareto_core::pipeline::convert_owned(bytes, settings, &mut hooks)
    }));
    let conv = match result {
        Ok(Ok(c)) => c,
        Ok(Err(e)) => return fail(format!("[{}] {e}", e.code())),
        Err(_) => return fail("[crashed] internal error while converting this file".into()),
    };
    // A leftover is replaced only while it is still empty (it may have been
    // completed by another run meanwhile).
    if job.leftover
        && !fs::symlink_metadata(job.dir.join(output)).is_ok_and(|m| m.is_file() && m.len() == 0)
    {
        return fail(format!("{output} changed since planning; not replaced"));
    }
    if let Err(e) = write_atomic(&job.dir, output, &conv.jpeg, replace) {
        return fail(format!("cannot write {output}: {e}"));
    }
    let mut t = totals.lock().unwrap();
    t.0 += input_len as u64;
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

fn same_dir(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

/// Read a regular file, refusing special files and oversized inputs before
/// allocating.
fn read_input(path: &Path) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut f = fs::File::open(path).map_err(|e| format!("cannot read: {e}"))?;
    let meta = f.metadata().map_err(|e| format!("cannot read: {e}"))?;
    if !meta.is_file() {
        return Err("not a regular file".into());
    }
    let max = pixelpareto_core::decode::MAX_FILE_BYTES as u64;
    if meta.len() > max {
        return Err(format!(
            "[too-large] file is {} MB; the limit is {} MB",
            meta.len() >> 20,
            max >> 20
        ));
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    Read::take(&mut f, max + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("cannot read: {e}"))?;
    if buf.len() as u64 > max {
        return Err("[too-large] file grew while reading".into());
    }
    Ok(buf)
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

    fn tiny_tiff(path: &Path) {
        let img = pixelpareto_core::synth::photo_like(24, 16, 1);
        fs::write(
            path,
            pixelpareto_core::synth::encode_tiff_raw(&img, false, None),
        )
        .unwrap();
    }

    fn args(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn report_never_overwrites_a_source_or_any_existing_file() {
        let d = tmp("report");
        let src = d.join("a.tif");
        tiny_tiff(&src);
        let before = fs::read(&src).unwrap();
        // A hard link to the source, an existing file, and the source itself.
        fs::hard_link(&src, d.join("r.json")).unwrap();
        for report in [d.join("r.json"), src.clone()] {
            let e = run(args(&[
                "--report",
                report.to_str().unwrap(),
                src.to_str().unwrap(),
            ]))
            .unwrap_err();
            assert!(e.contains("exists"), "{e}");
            assert_eq!(fs::read(&src).unwrap(), before);
        }
        // The planned output JPEG as report path.
        let e = run(args(&[
            "--report",
            d.join("a.jpg").to_str().unwrap(),
            d.to_str().unwrap(),
        ]))
        .unwrap_err();
        assert!(e.contains("collides"), "{e}");
        assert!(!d.join("a.jpg").exists());
        // A fresh path works and is complete JSON.
        let r = d.join("new-report.json");
        let _ = run(args(&[
            "--report",
            r.to_str().unwrap(),
            d.to_str().unwrap(),
        ]))
        .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&fs::read(&r).unwrap()).unwrap();
        assert_eq!(v[0]["status"], "converted");
        assert_eq!(fs::read(&src).unwrap(), before);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn the_same_file_named_twice_converts_once_and_unknown_files_error() {
        let d = tmp("alias");
        tiny_tiff(&d.join("Photo.tif"));
        // Same file named twice and via its directory: converted once.
        let p = d.join("Photo.tif");
        let _ = run(args(&[
            p.to_str().unwrap(),
            p.to_str().unwrap(),
            d.to_str().unwrap(),
        ]))
        .unwrap();
        assert!(d.join("Photo.jpg").exists());
        // A non-input file and a missing one are errors, not silent no-ops.
        fs::write(d.join("notes.txt"), b"x").unwrap();
        assert!(run(args(&[d.join("notes.txt").to_str().unwrap()])).is_err());
        assert!(run(args(&[d.join("missing.tif").to_str().unwrap()])).is_err());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn inputs_differing_only_in_case_are_distinct_files() {
        let d = tmp("case");
        tiny_tiff(&d.join("A.tif"));
        if d.join("a.tif").exists() {
            // Case-insensitive file system (macOS, Windows): nothing to test.
            fs::remove_dir_all(&d).unwrap();
            return;
        }
        tiny_tiff(&d.join("a.tif"));
        let _ = run(args(&[d.to_str().unwrap()])).unwrap();
        let mut jpegs: Vec<String> = list_dir(&d)
            .unwrap()
            .into_iter()
            .filter(|n| n.ends_with(".jpg"))
            .collect();
        jpegs.sort();
        // Rule 3 and 4 of naming.rs (shared vectors): full names, then a number.
        assert_eq!(jpegs, vec!["A.tif.jpg", "a.tif (2).jpg"]);

        // An explicit file selects exactly that entry.
        let e = tmp("case-explicit");
        tiny_tiff(&e.join("A.tif"));
        tiny_tiff(&e.join("a.tif"));
        let _ = run(args(&[e.join("a.tif").to_str().unwrap()])).unwrap();
        let jpegs: Vec<String> = list_dir(&e)
            .unwrap()
            .into_iter()
            .filter(|n| n.ends_with(".jpg"))
            .collect();
        assert_eq!(jpegs, vec!["a.tif (2).jpg"]);
        fs::remove_dir_all(&d).unwrap();
        fs::remove_dir_all(&e).unwrap();
    }

    #[test]
    fn explicit_entry_prefers_exact_names_and_needs_unambiguous_keys() {
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let both = names(&["A.tif", "a.tif", "notes.txt"]);
        assert_eq!(explicit_entry(&both, "a.tif"), Ok("a.tif".into()));
        assert_eq!(explicit_entry(&both, "A.tif"), Ok("A.tif".into()));
        assert!(explicit_entry(&both, "a.TIF").is_err_and(|e| e.contains("ambiguous")));
        let one = names(&["Photo.tif", "photo.jpg"]);
        assert_eq!(explicit_entry(&one, "photo.TIF"), Ok("Photo.tif".into()));
        // NFD spelling of a precomposed (NFC) entry.
        let cafe = names(&["Caf\u{e9}.tif"]);
        assert_eq!(
            explicit_entry(&cafe, "Cafe\u{301}.tif"),
            Ok("Caf\u{e9}.tif".into())
        );
        assert_eq!(explicit_entry(&one, "other.tif"), Err("not found"));
        // Only inputs can be key matches.
        assert_eq!(explicit_entry(&one, "PHOTO.JPG"), Err("not found"));
    }

    #[test]
    fn explicit_file_in_another_case_works_on_case_insensitive_file_systems() {
        let d = tmp("case-insensitive");
        tiny_tiff(&d.join("Photo.tif"));
        if !d.join("photo.TIF").exists() {
            // Case-sensitive file system: covered by the test above.
            fs::remove_dir_all(&d).unwrap();
            return;
        }
        let _ = run(args(&[d.join("photo.TIF").to_str().unwrap()])).unwrap();
        assert!(list_dir(&d).unwrap().contains(&"Photo.jpg".to_string()));
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn the_same_directory_spelled_differently_converts_once() {
        let d = tmp("dirspell");
        tiny_tiff(&d.join("a.tif"));
        // `d/../<name>/a.tif`: same directory, different path text.
        let dotted = d.join("..").join(d.file_name().unwrap()).join("a.tif");
        let report = std::env::temp_dir().join(format!("pp-dirspell-{}.json", std::process::id()));
        let _ = fs::remove_file(&report);
        let _ = run(args(&[
            "--report",
            report.to_str().unwrap(),
            dotted.to_str().unwrap(),
            d.to_str().unwrap(),
        ]))
        .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&fs::read(&report).unwrap()).unwrap();
        assert_eq!(v.as_array().unwrap().len(), 1, "{v}");
        assert_eq!(v[0]["status"], "converted");
        fs::remove_file(&report).unwrap();
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn only_our_partial_names_are_cleaned_up() {
        let d = tmp("strict-partials");
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        let ours = ".a.jpg.123-0.pixelpareto-partial";
        let foreign = ".notes.pixelpareto-partial";
        for n in [ours, foreign] {
            let f = fs::File::create(d.join(n)).unwrap();
            f.set_modified(old).unwrap();
        }
        remove_stale_partials(&d, &list_dir(&d).unwrap());
        assert!(!d.join(ours).exists());
        assert!(d.join(foreign).exists());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn concurrent_writers_use_distinct_partials_and_fresh_partials_survive_cleanup() {
        let d = tmp("partials");
        // A fresh foreign partial (another run in progress) is not deleted.
        let foreign = d.join(".x.jpg.123-0.pixelpareto-partial");
        fs::write(&foreign, b"in progress").unwrap();
        remove_stale_partials(&d, &list_dir(&d).unwrap());
        assert!(foreign.exists());
        // Two writers for the same name: exactly one wins, no partial left.
        let results: Vec<_> = std::thread::scope(|s| {
            let a = s.spawn(|| write_atomic(&d, "same.jpg", b"one", false));
            let b = s.spawn(|| write_atomic(&d, "same.jpg", b"two", false));
            vec![a.join().unwrap(), b.join().unwrap()]
        });
        assert_eq!(
            results.iter().filter(|r| r.is_ok()).count(),
            1,
            "{results:?}"
        );
        let mut names = list_dir(&d).unwrap();
        names.sort();
        assert_eq!(names, vec![".x.jpg.123-0.pixelpareto-partial", "same.jpg"]);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn empty_leftover_jpegs_are_replaced_but_real_ones_skipped() {
        let d = tmp("empty-leftover");
        tiny_tiff(&d.join("a.tif"));
        tiny_tiff(&d.join("b.tif"));
        fs::write(d.join("a.jpg"), b"").unwrap();
        fs::write(d.join("b.jpg"), b"not empty").unwrap();
        let _ = run(args(&[d.to_str().unwrap()])).unwrap();
        assert!(
            fs::read(d.join("a.jpg"))
                .unwrap()
                .starts_with(&[0xFF, 0xD8])
        );
        assert_eq!(fs::read(d.join("b.jpg")).unwrap(), b"not empty");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn long_output_names_get_short_partial_names() {
        let d = tmp("longname");
        let name = format!("{}.jpg", "x".repeat(245));
        write_atomic(&d, &name, b"jpeg", false).unwrap();
        assert_eq!(fs::read(d.join(&name)).unwrap(), b"jpeg");
        assert!(unique_partial(&name).len() < 100);
        assert!(naming::is_partial(&unique_partial(&name)));
        assert!(naming::is_partial(&unique_partial("a (2).jpg")));
        fs::remove_dir_all(&d).unwrap();
    }
}
