//! Encoders for the quality/size suites, all run as separate processes so
//! time and peak memory are measured the same way for each:
//!
//! - zenjpeg: this binary's hidden `bench-encode` command (or another build
//!   of it, e.g. one patched to the SIMD fork), 16-bit input.
//! - Google jpegli: `cjpegli`, 16-bit PPM input.
//! - MozJPEG: `cjpeg` from mozjpeg (defaults: progressive, trellis), 8-bit.
//! - libjpeg-turbo: `cjpeg -optimize -progressive`, 8-bit.
//!
//! External tools are looked up on `PATH` (MozJPEG and libjpeg-turbo both
//! call their tool `cjpeg`; they are told apart by `cjpeg -version`), or
//! given explicitly. A missing tool is skipped with a note.

use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::Instant;

use pixelpareto_core::decode::Samples;
use pixelpareto_core::encode::{EncodeInput, EncodeParams, encode};
use pixelpareto_core::settings::{Chroma, Effort, Progressive};
use pixelpareto_core::synth::SynthImage;

use crate::args::Args;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    Zenjpeg(Effort),
    Jpegli,
    Mozjpeg,
    LibjpegTurbo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sub {
    S444,
    S420,
}

impl Sub {
    /// "444" or "420", as the encoders' flags spell it.
    fn digits(self) -> &'static str {
        match self {
            Sub::S444 => "444",
            Sub::S420 => "420",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Sub::S444 => "4:4:4",
            Sub::S420 => "4:2:0",
        }
    }
}

/// One encoder configuration in a sweep.
#[derive(Debug, Clone)]
pub struct Encoder {
    /// Short name without chroma, e.g. "zenjpeg balanced", "jpegli".
    pub base: String,
    pub family: Family,
    pub exe: PathBuf,
    pub sub: Sub,
}

impl Encoder {
    pub fn name(&self) -> String {
        format!("{} {}", self.base, self.sub.label())
    }

    /// Bit depth of the input this encoder is given.
    pub fn input_bits(&self) -> u8 {
        match self.family {
            Family::Zenjpeg(_) | Family::Jpegli => 16,
            Family::Mozjpeg | Family::LibjpegTurbo => 8,
        }
    }

    fn command(&self, quality: u8, input: &Path, output: &Path) -> Command {
        let q = quality.to_string();
        let mut c = Command::new(&self.exe);
        match self.family {
            Family::Zenjpeg(effort) => {
                c.arg("bench-encode")
                    .args(["--quality", &q])
                    .args([
                        "--effort",
                        match effort {
                            Effort::Fast => "fast",
                            Effort::Balanced => "balanced",
                        },
                    ])
                    .args(["--chroma", self.sub.digits()])
                    .arg("--out")
                    .arg(output)
                    .arg(input);
            }
            Family::Jpegli => {
                c.arg(input)
                    .arg(output)
                    .args(["-q", &q])
                    .arg(format!("--chroma_subsampling={}", self.sub.digits()));
            }
            Family::Mozjpeg | Family::LibjpegTurbo => {
                c.args(["-quality", &q]);
                if self.family == Family::LibjpegTurbo {
                    c.args(["-optimize", "-progressive"]);
                }
                c.args([
                    "-sample",
                    match self.sub {
                        Sub::S444 => "1x1",
                        Sub::S420 => "2x2",
                    },
                ])
                .arg("-outfile")
                .arg(output)
                .arg(input);
            }
        }
        c
    }
}

/// Measured cost of one encode.
#[derive(Debug, Clone, Copy, Default)]
pub struct Cost {
    /// Wall-clock time of the encoder process, including reading its input.
    pub wall_s: f64,
    /// User + system CPU time, when `/usr/bin/time` reports it.
    pub cpu_s: Option<f64>,
    /// Peak resident set size of the process in bytes, when available.
    pub peak_rss: Option<u64>,
}

/// How to wrap a command to learn its CPU time and peak memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Timer {
    /// BSD/macOS `/usr/bin/time -l` (peak RSS in bytes on macOS, KiB on
    /// the other BSDs).
    Bsd,
    /// GNU `/usr/bin/time -v` (peak RSS in KiB).
    Gnu,
    /// Wall time only.
    None,
}

const TIME: &str = "/usr/bin/time";

impl Timer {
    pub fn detect() -> Self {
        let Ok(exe) = std::env::current_exe() else {
            return Timer::None;
        };
        for (t, flag) in [(Timer::Gnu, "-v"), (Timer::Bsd, "-l")] {
            let Ok(out) = Command::new(TIME)
                .env("LC_ALL", "C")
                .arg(flag)
                .arg(&exe)
                .arg("--version")
                .output()
            else {
                return Timer::None;
            };
            let stderr = String::from_utf8_lossy(&out.stderr);
            if out.status.success() && parse_time_output(t, &stderr).1.is_some() {
                return t;
            }
        }
        Timer::None
    }

    pub fn describe(self) -> &'static str {
        match self {
            Timer::Bsd => "`/usr/bin/time -l`",
            Timer::Gnu => "`/usr/bin/time -v`",
            Timer::None => "not available (no /usr/bin/time)",
        }
    }
}

/// CPU seconds (user + sys) and peak RSS bytes from `/usr/bin/time` output.
pub fn parse_time_output(timer: Timer, stderr: &str) -> (Option<f64>, Option<u64>) {
    let (mut user, mut sys, mut rss) = (None, None, None);
    for line in stderr.lines() {
        let line = line.trim();
        match timer {
            Timer::Bsd => {
                // "0.10 real         0.08 user         0.01 sys"
                let words: Vec<&str> = line.split_whitespace().collect();
                if words.len() == 6 && words[1] == "real" && words[3] == "user" {
                    user = words[2].parse::<f64>().ok();
                    sys = words[4].parse::<f64>().ok();
                }
                if let Some(n) = line.strip_suffix("maximum resident set size") {
                    // Bytes on macOS, KiB on the other BSDs.
                    let unit = if cfg!(target_os = "macos") { 1 } else { 1024 };
                    rss = n.trim().parse::<u64>().ok().map(|v| v.saturating_mul(unit));
                }
            }
            Timer::Gnu => {
                let value = |prefix: &str| line.strip_prefix(prefix).map(str::trim);
                if let Some(v) = value("User time (seconds):") {
                    user = v.parse().ok();
                } else if let Some(v) = value("System time (seconds):") {
                    sys = v.parse().ok();
                } else if let Some(v) = value("Maximum resident set size (kbytes):") {
                    rss = v.parse::<u64>().ok().map(|k| k.saturating_mul(1024));
                }
            }
            Timer::None => {}
        }
    }
    let cpu = match (user, sys) {
        (Some(u), Some(s)) => Some(u + s),
        _ => None,
    };
    (cpu, rss)
}

/// Run one encode; returns the JPEG and its cost.
pub fn run(
    enc: &Encoder,
    quality: u8,
    input: &Path,
    output: &Path,
    timer: Timer,
) -> Result<(Vec<u8>, Cost), String> {
    let inner = enc.command(quality, input, output);
    let mut cmd = match timer {
        Timer::None => inner,
        Timer::Bsd | Timer::Gnu => {
            let mut c = Command::new(TIME);
            // C locale: decimal points in the times we parse.
            c.env("LC_ALL", "C")
                .arg(if timer == Timer::Bsd { "-l" } else { "-v" })
                .arg(inner.get_program())
                .args(inner.get_args());
            c
        }
    };
    let _ = std::fs::remove_file(output);
    let t = Instant::now();
    let out = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("{}: {e}", enc.exe.display()))?;
    let wall_s = t.elapsed().as_secs_f64();
    let stderr = String::from_utf8_lossy(&out.stderr);
    if !out.status.success() {
        return Err(format!(
            "{} failed at quality {quality}: {}",
            enc.name(),
            stderr.trim()
        ));
    }
    let jpeg = std::fs::read(output)
        .map_err(|e| format!("{} wrote no output ({e}): {}", enc.name(), stderr.trim()))?;
    let _ = std::fs::remove_file(output);
    let (cpu_s, peak_rss) = parse_time_output(timer, &stderr);
    Ok((
        jpeg,
        Cost {
            wall_s,
            cpu_s,
            peak_rss,
        },
    ))
}

/// All files named `name` (plus the platform's executable suffix) on PATH,
/// in PATH order.
fn on_path(name: &str) -> Vec<PathBuf> {
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join(&file))
        .filter(|p| p.is_file())
        .collect()
}

fn version_text(exe: &Path) -> Option<String> {
    let out = Command::new(exe)
        .arg("-version")
        .stdin(Stdio::null())
        .output()
        .ok()?;
    Some(format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    ))
}

/// Which libjpeg flavor a `cjpeg`/`djpeg` binary is, from `-version`.
pub fn flavor(version: &str) -> Option<Family> {
    let v = version.to_ascii_lowercase();
    if v.contains("mozjpeg") {
        Some(Family::Mozjpeg)
    } else if v.contains("libjpeg-turbo") {
        Some(Family::LibjpegTurbo)
    } else {
        None
    }
}

/// First binary named `name` on PATH whose `-version` says `want`.
pub fn find_flavor(name: &str, want: Family) -> Option<(PathBuf, String)> {
    on_path(name).into_iter().find_map(|p| {
        let v = version_text(&p)?;
        (flavor(&v) == Some(want)).then(|| (p, first_line(&v)))
    })
}

fn first_line(s: &str) -> String {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string()
}

/// Encoder discovery options from the command line.
pub struct ToolOptions {
    pub cjpegli: Option<String>,
    pub mozjpeg: Option<String>,
    pub libjpeg_turbo: Option<String>,
    pub zenjpeg_alt: Option<String>,
    pub zenjpeg_alt_label: String,
    pub external: bool,
}

impl ToolOptions {
    pub fn parse(a: &mut Args) -> Result<Self, String> {
        Ok(Self {
            cjpegli: a.value(&["--cjpegli"])?,
            mozjpeg: a.value(&["--mozjpeg"])?,
            libjpeg_turbo: a.value(&["--libjpeg-turbo"])?,
            zenjpeg_alt: a.value(&["--zenjpeg-alt"])?,
            zenjpeg_alt_label: a
                .value(&["--zenjpeg-alt-label"])?
                .unwrap_or_else(|| "zenjpeg alt".into()),
            external: !a.flag(&["--no-external"]),
        })
    }
}

/// Encoders found, with one line of provenance each, and notes on skipped ones.
pub struct Toolset {
    /// (base name, family, executable, version/provenance)
    pub tools: Vec<(String, Family, PathBuf, String)>,
    pub skipped: Vec<String>,
}

pub fn discover(o: &ToolOptions) -> Result<Toolset, String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut tools = vec![
        (
            "zenjpeg balanced".to_string(),
            Family::Zenjpeg(Effort::Balanced),
            me.clone(),
            format!("pixelpareto {}", env!("CARGO_PKG_VERSION")),
        ),
        (
            "zenjpeg fast".to_string(),
            Family::Zenjpeg(Effort::Fast),
            me,
            "same binary".to_string(),
        ),
    ];
    let label = &o.zenjpeg_alt_label;
    if label.is_empty() || label.contains([',', '|', '\n', '\r']) || label == "zenjpeg" {
        return Err(format!(
            "--zenjpeg-alt-label '{label}': use a short name without ',' or '|', other than 'zenjpeg'"
        ));
    }
    if let Some(alt) = &o.zenjpeg_alt {
        let p = checked(alt, "--zenjpeg-alt")?;
        tools.push((
            format!("{} balanced", o.zenjpeg_alt_label),
            Family::Zenjpeg(Effort::Balanced),
            p,
            "alternate pixelpareto build".to_string(),
        ));
    }
    let mut skipped = Vec::new();
    if !o.external {
        skipped.push("external encoders (--no-external)".into());
        return Ok(Toolset { tools, skipped });
    }
    // jpegli has no `-version`; accept any `cjpegli`.
    let jpegli = match &o.cjpegli {
        Some(p) => Some(checked(p, "--cjpegli")?),
        None => on_path("cjpegli").into_iter().next(),
    };
    match jpegli {
        Some(p) => tools.push((
            "jpegli".into(),
            Family::Jpegli,
            p,
            "cjpegli".into(),
        )),
        None => skipped.push(
            "jpegli: `cjpegli` not found on PATH (build it from github.com/google/jpegli, or pass --cjpegli)"
                .into(),
        ),
    }
    for (family, base, given, flag, hint) in [
        (
            Family::Mozjpeg,
            "mozjpeg",
            &o.mozjpeg,
            "--mozjpeg",
            "no `cjpeg` on PATH reports mozjpeg (e.g. Homebrew's keg-only /opt/homebrew/opt/mozjpeg/bin); pass --mozjpeg",
        ),
        (
            Family::LibjpegTurbo,
            "libjpeg-turbo",
            &o.libjpeg_turbo,
            "--libjpeg-turbo",
            "no `cjpeg` on PATH reports libjpeg-turbo; pass --libjpeg-turbo",
        ),
    ] {
        let found = match given {
            Some(p) => {
                let p = checked(p, flag)?;
                let v = version_text(&p).unwrap_or_default();
                if flavor(&v) != Some(family) {
                    return Err(format!(
                        "{flag}: {} does not report {base} in `-version`",
                        p.display()
                    ));
                }
                Some((p, first_line(&v)))
            }
            None => find_flavor("cjpeg", family),
        };
        match found {
            Some((p, v)) => tools.push((base.into(), family, p, v)),
            None => skipped.push(format!("{base}: {hint}")),
        }
    }
    Ok(Toolset { tools, skipped })
}

fn checked(p: &str, flag: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(p);
    if p.is_file() {
        Ok(p)
    } else {
        Err(format!("{flag}: {} is not a file", p.display()))
    }
}

/// Binary PPM (P6): 16-bit big-endian samples, or the 8-bit rounding.
pub fn write_ppm(img: &SynthImage, bits: u8, path: &Path) -> Result<(), String> {
    let Samples::U16(v) = &img.samples else {
        return Err("expected 16-bit samples".into());
    };
    if img.channels != 3 {
        return Err("expected RGB".into());
    }
    let max = if bits == 16 { 65535 } else { 255 };
    let file = std::fs::File::create(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut f = std::io::BufWriter::new(file);
    let header = format!("P6\n{} {}\n{max}\n", img.width, img.height);
    let write = |f: &mut std::io::BufWriter<std::fs::File>| -> std::io::Result<()> {
        f.write_all(header.as_bytes())?;
        for &s in v {
            if bits == 16 {
                f.write_all(&s.to_be_bytes())?;
            } else {
                f.write_all(&[to_8bit(s)])?;
            }
        }
        f.flush()
    };
    write(&mut f).map_err(|e| e.to_string())
}

/// Nearest 8-bit code value.
pub fn to_8bit(s: u16) -> u8 {
    ((u32::from(s) * 255 + 32767) / 65535) as u8
}

/// Read a binary PPM (P6, maxval 255 or 65535) as 16-bit RGB.
pub fn read_ppm(r: impl Read) -> Result<SynthImage, String> {
    let mut r = BufReader::new(r);
    let mut fields = Vec::new();
    // Header: magic, width, height, maxval; '#' comments; one whitespace byte
    // after maxval. At most 4 KiB.
    let mut header_bytes = 0;
    let mut next = |r: &mut BufReader<_>| -> Result<u8, String> {
        header_bytes += 1;
        if header_bytes > 4096 {
            return Err("PPM header too long".into());
        }
        let mut b = [0u8];
        r.read_exact(&mut b).map_err(|_| "truncated PPM header")?;
        Ok(b[0])
    };
    while fields.len() < 4 {
        let mut token = Vec::new();
        loop {
            match next(&mut r)? {
                b'#' if token.is_empty() => while next(&mut r)? != b'\n' {},
                c if c.is_ascii_whitespace() => {
                    if !token.is_empty() {
                        break;
                    }
                }
                c => {
                    token.push(c);
                    if token.len() > 16 {
                        return Err("bad PPM header".into());
                    }
                }
            }
        }
        fields.push(String::from_utf8_lossy(&token).into_owned());
    }
    if fields[0] != "P6" {
        return Err("not a binary PPM (P6)".into());
    }
    let num = |s: &str| s.parse::<u32>().map_err(|_| format!("bad PPM field '{s}'"));
    let (w, h, max) = (num(&fields[1])?, num(&fields[2])?, num(&fields[3])?);
    // u32 × u32 fits in u64; check the pixel count before multiplying by 3.
    let pixels = u64::from(w) * u64::from(h);
    if w == 0 || h == 0 || pixels > pixelpareto_core::decode::MAX_PIXELS {
        return Err("PPM dimensions out of range".into());
    }
    let n = usize::try_from(pixels * 3).map_err(|_| "PPM dimensions out of range")?;
    let samples = match max {
        255 => {
            let mut buf = vec![0u8; n];
            r.read_exact(&mut buf).map_err(|_| "truncated PPM data")?;
            buf.iter().map(|&s| u16::from(s) * 257).collect()
        }
        65535 => {
            let mut out = Vec::with_capacity(n);
            let mut chunk = vec![0u8; 1 << 16];
            while out.len() < n {
                let want = ((n - out.len()) * 2).min(chunk.len());
                r.read_exact(&mut chunk[..want])
                    .map_err(|_| "truncated PPM data")?;
                out.extend(
                    chunk[..want]
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|&b| u16::from_be_bytes(b)),
                );
            }
            out
        }
        _ => return Err(format!("unsupported PPM maxval {max}")),
    };
    Ok(SynthImage {
        width: w,
        height: h,
        channels: 3,
        samples: Samples::U16(samples),
    })
}

/// Hidden command `pixelpareto bench-encode`: encode a PPM with zenjpeg
/// exactly as the benchmark's in-process code would, writing the JPEG to
/// `--out`. Exists so zenjpeg is timed and memory-measured like the external
/// encoders (as its own process, reading its input file).
pub fn bench_encode(argv: Vec<String>) -> Result<ExitCode, String> {
    let mut a = Args::new(argv);
    let quality: f32 = a.parsed(&["--quality"])?.ok_or("--quality is required")?;
    let effort = match a.value(&["--effort"])?.as_deref() {
        Some("fast") => Effort::Fast,
        Some("balanced") => Effort::Balanced,
        o => return Err(format!("invalid --effort {o:?}")),
    };
    let chroma = match a.value(&["--chroma"])?.as_deref() {
        Some("444") => Chroma::S444,
        Some("420") => Chroma::S420,
        o => return Err(format!("invalid --chroma {o:?}")),
    };
    let out = a.value(&["--out"])?.ok_or("--out is required")?;
    let [input] = <[String; 1]>::try_from(a.positionals()?)
        .map_err(|_| "expected exactly one input PPM".to_string())?;
    let img = read_ppm(std::fs::File::open(&input).map_err(|e| format!("{input}: {e}"))?)?;
    let jpeg = encode(
        &EncodeInput {
            width: img.width,
            height: img.height,
            channels: 3,
            samples: &img.samples,
        },
        &EncodeParams {
            quality,
            chroma: Some(chroma),
            progressive: Progressive::Standard,
            effort,
            adaptive_quantization: true,
        },
        &mut |_| {},
    )
    .map_err(|e| e.to_string())?;
    std::fs::write(&out, jpeg).map_err(|e| format!("{out}: {e}"))?;
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bsd_time_output() {
        let s = "some tool message\n        0.31 real         0.25 user         0.04 sys\n\
                 \x20           123445248  maximum resident set size\n\
                 \x20                  0  average shared memory size\n\
                 \x20            1196440  peak memory footprint\n";
        let (cpu, rss) = parse_time_output(Timer::Bsd, s);
        assert!((cpu.unwrap() - 0.29).abs() < 1e-9);
        let unit = if cfg!(target_os = "macos") { 1 } else { 1024 };
        assert_eq!(rss, Some(123_445_248 * unit));
    }

    #[test]
    fn parses_gnu_time_output() {
        let s = "\tCommand being timed: \"cjpeg -quality 90\"\n\
                 \tUser time (seconds): 0.25\n\
                 \tSystem time (seconds): 0.04\n\
                 \tMaximum resident set size (kbytes): 120552\n";
        let (cpu, rss) = parse_time_output(Timer::Gnu, s);
        assert!((cpu.unwrap() - 0.29).abs() < 1e-9);
        assert_eq!(rss, Some(120_552 * 1024));
        assert_eq!(parse_time_output(Timer::None, s), (None, None));
        assert_eq!(parse_time_output(Timer::Gnu, "nothing"), (None, None));
    }

    #[test]
    fn tells_libjpeg_flavors_apart() {
        assert_eq!(
            flavor("mozjpeg version 4.1.5 (build 20231012)"),
            Some(Family::Mozjpeg)
        );
        assert_eq!(
            flavor("libjpeg-turbo version 3.2.1 (build 20261026)"),
            Some(Family::LibjpegTurbo)
        );
        assert_eq!(flavor("Independent JPEG Group's CJPEG, version 9f"), None);
    }

    #[test]
    fn ppm_round_trip_16_and_8_bit() {
        let img = SynthImage {
            width: 3,
            height: 2,
            channels: 3,
            samples: Samples::U16((0..18).map(|i| i * 3641).collect()),
        };
        let dir = std::env::temp_dir().join(format!("pixelpareto-ppm-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p16 = dir.join("a16.ppm");
        write_ppm(&img, 16, &p16).unwrap();
        assert_eq!(read_ppm(std::fs::File::open(&p16).unwrap()).unwrap(), img);
        let p8 = dir.join("a8.ppm");
        write_ppm(&img, 8, &p8).unwrap();
        let back = read_ppm(std::fs::File::open(&p8).unwrap()).unwrap();
        let Samples::U16(b) = back.samples else {
            unreachable!()
        };
        let Samples::U16(o) = &img.samples else {
            unreachable!()
        };
        for (&x, &y) in o.iter().zip(&b) {
            assert_eq!(y, u16::from(to_8bit(x)) * 257);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ppm_header_with_comments_and_bad_input() {
        let mut data = b"P6\n# made by a test\n2 1\n255\n".to_vec();
        data.extend([1, 2, 3, 4, 5, 6]);
        let img = read_ppm(&data[..]).unwrap();
        assert_eq!((img.width, img.height), (2, 1));
        assert!(read_ppm(&b"P5\n1 1\n255\n\0"[..]).is_err());
        assert!(read_ppm(&b"P6\n2 2\n255\n\0\0"[..]).is_err());
        assert!(read_ppm(&b"P6\n1 1\n1023\n\0\0\0\0\0\0"[..]).is_err());
        assert!(read_ppm(&b"P6\n0 1\n255\n"[..]).is_err());
        assert!(read_ppm(&b"P6\n99999999 99999999\n255\n"[..]).is_err());
        // Largest u32 dimensions: must not overflow (or panic) before the bounds check.
        assert!(read_ppm(&b"P6\n4294967295 4294967295\n255\n"[..]).is_err());
        assert!(read_ppm(&b"P6\n4294967296 1\n255\n"[..]).is_err());
        // A comment that never ends must not be read without bound.
        let mut long = b"P6\n#".to_vec();
        long.extend(std::iter::repeat_n(b'x', 10_000));
        assert!(read_ppm(&long[..]).is_err());
        assert!(read_ppm(&b"P6"[..]).is_err());
    }

    #[test]
    fn commands_use_the_same_chroma_subsampling() {
        let mk = |family, sub| Encoder {
            base: "x".into(),
            family,
            exe: PathBuf::from("tool"),
            sub,
        };
        let args = |e: &Encoder| -> Vec<String> {
            e.command(90, Path::new("in.ppm"), Path::new("out.jpg"))
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };
        let a = args(&mk(Family::Jpegli, Sub::S420));
        assert!(a.contains(&"--chroma_subsampling=420".to_string()), "{a:?}");
        let a = args(&mk(Family::LibjpegTurbo, Sub::S444));
        assert!(a.windows(2).any(|w| w == ["-sample", "1x1"]), "{a:?}");
        assert!(a.contains(&"-optimize".to_string()));
        let a = args(&mk(Family::Mozjpeg, Sub::S420));
        assert!(a.windows(2).any(|w| w == ["-sample", "2x2"]), "{a:?}");
        assert!(!a.contains(&"-optimize".to_string()), "mozjpeg defaults");
        let a = args(&mk(Family::Zenjpeg(Effort::Fast), Sub::S420));
        assert!(a.windows(2).any(|w| w == ["--chroma", "420"]), "{a:?}");
        assert!(a.windows(2).any(|w| w == ["--effort", "fast"]), "{a:?}");
    }
}
