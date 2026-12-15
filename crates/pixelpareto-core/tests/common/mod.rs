//! Shared helpers for integration tests.
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command;

use pixelpareto_core::decode::Samples;
use zenjpeg::decoder::{Decoder, OutputTarget};
use zenjpeg::encoder::Unstoppable;

/// Frame info parsed from a JPEG's SOF marker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    /// 0xC0 baseline, 0xC1 extended sequential, 0xC2 progressive.
    pub sof: u8,
    pub width: u16,
    pub height: u16,
    /// (h, v) sampling factors per component.
    pub sampling: Vec<(u8, u8)>,
}

/// Walk JPEG markers up to SOS and return the frame header and all marker codes seen.
pub fn frame(jpeg: &[u8]) -> (Frame, Vec<u8>) {
    assert_eq!(&jpeg[..2], &[0xFF, 0xD8], "missing SOI");
    assert_eq!(&jpeg[jpeg.len() - 2..], &[0xFF, 0xD9], "missing EOI");
    let mut i = 2;
    let mut markers = Vec::new();
    let mut frame = None;
    while i + 4 <= jpeg.len() {
        assert_eq!(jpeg[i], 0xFF, "marker expected at {i}");
        let m = jpeg[i + 1];
        markers.push(m);
        let len = usize::from(u16::from_be_bytes([jpeg[i + 2], jpeg[i + 3]]));
        if matches!(m, 0xC0..=0xC2) {
            let p = &jpeg[i + 4..i + 2 + len];
            let n = usize::from(p[5]);
            frame = Some(Frame {
                sof: m,
                height: u16::from_be_bytes([p[1], p[2]]),
                width: u16::from_be_bytes([p[3], p[4]]),
                sampling: (0..n)
                    .map(|k| (p[7 + 3 * k] >> 4, p[7 + 3 * k] & 15))
                    .collect(),
            });
        }
        if m == 0xDA {
            break;
        }
        i += 2 + len;
    }
    (frame.expect("no SOF"), markers)
}

/// Decode with zenjpeg to f32 code values (0–1), interleaved.
pub fn decode_f32(jpeg: &[u8]) -> (u32, u32, Vec<f32>) {
    let d = Decoder::new()
        .output_target(OutputTarget::SrgbF32)
        .decode(jpeg, Unstoppable)
        .unwrap();
    let (w, h) = d.dimensions();
    (w, h, d.pixels_f32().unwrap().to_vec())
}

pub fn to_unit(samples: &Samples) -> Vec<f32> {
    match samples {
        Samples::U8(v) => v.iter().map(|&s| f32::from(s) / 255.0).collect(),
        Samples::U16(v) => v.iter().map(|&s| f32::from(s) / 65535.0).collect(),
    }
}

pub fn psnr(a: &[f32], b: &[f32]) -> f64 {
    assert_eq!(a.len(), b.len());
    let se: f64 = a.iter().zip(b).map(|(x, y)| f64::from(x - y).powi(2)).sum();
    10.0 * (a.len() as f64 / se).log10()
}

pub fn tool(name: &str) -> Option<PathBuf> {
    let out = Command::new("which").arg(name).output().ok()?;
    out.status
        .success()
        .then(|| PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()))
}

/// Return the tool or skip (or fail when PIXELPARETO_REQUIRE_TOOLS=1, as in CI).
pub fn require_tool(name: &str) -> Option<PathBuf> {
    match tool(name) {
        Some(p) => Some(p),
        None if std::env::var("PIXELPARETO_REQUIRE_TOOLS").as_deref() == Ok("1") => {
            panic!("{name} is required (PIXELPARETO_REQUIRE_TOOLS=1) but not installed")
        }
        None => {
            eprintln!("skipping: {name} not installed");
            None
        }
    }
}

pub fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("pixelpareto-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Read a binary PPM/PGM (P6/P5, maxval 255 or 65535) as unit floats.
pub fn read_pnm(path: &Path) -> (u32, u32, u8, Vec<f32>) {
    let data = std::fs::read(path).unwrap();
    let mut fields = Vec::new();
    let mut i = 0;
    while fields.len() < 4 {
        while data[i].is_ascii_whitespace() {
            i += 1;
        }
        if data[i] == b'#' {
            while data[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        let start = i;
        while !data[i].is_ascii_whitespace() {
            i += 1;
        }
        fields.push(String::from_utf8_lossy(&data[start..i]).to_string());
    }
    i += 1;
    let channels = if fields[0] == "P6" { 3 } else { 1 };
    let (w, h, max): (u32, u32, u32) = (
        fields[1].parse().unwrap(),
        fields[2].parse().unwrap(),
        fields[3].parse().unwrap(),
    );
    let px = &data[i..];
    let v = if max > 255 {
        px.as_chunks::<2>()
            .0
            .iter()
            .map(|b| f32::from(u16::from_be_bytes(*b)) / max as f32)
            .collect()
    } else {
        px.iter().map(|&b| f32::from(b) / max as f32).collect()
    };
    (w, h, channels, v)
}
