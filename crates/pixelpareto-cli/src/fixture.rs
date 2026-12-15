//! `pixelpareto gen-fixture`: deterministic synthetic TIFFs of any size.

use std::process::ExitCode;

use pixelpareto_core::color::compact;
use pixelpareto_core::synth::{TiffCompression, TiffOptions, encode_tiff, photo_like};

use crate::args::Args;

pub fn run(argv: Vec<String>) -> Result<ExitCode, String> {
    let mut a = Args::new(argv);
    let width: u32 = a.parsed(&["--width"])?.unwrap_or(6000);
    let height: u32 = a.parsed(&["--height"])?.unwrap_or(4000);
    let seed: u64 = a.parsed(&["--seed"])?.unwrap_or(1);
    let bits: u8 = a.parsed(&["--bits"])?.unwrap_or(16);
    let compression = match a.value(&["--compression"])?.as_deref() {
        None | Some("zip") => TiffCompression::Deflate,
        Some("none") => TiffCompression::None,
        Some("lzw") => TiffCompression::Lzw,
        Some("packbits") => TiffCompression::PackBits,
        Some(o) => return Err(format!("invalid --compression '{o}'")),
    };
    let predictor = !a.flag(&["--no-predictor"])
        && compression != TiffCompression::None
        && compression != TiffCompression::PackBits;
    let gray = a.flag(&["--gray"]);
    let icc = match a.value(&["--profile"])?.as_deref() {
        None | Some("srgb") => Some(if gray {
            compact::GRAY_SRGB
        } else {
            compact::SRGB
        }),
        Some("p3") => Some(compact::DISPLAY_P3),
        Some("adobe") => Some(compact::ADOBE_RGB),
        Some("prophoto") => Some(compact::PROPHOTO),
        Some("none") => None,
        Some(o) => return Err(format!("invalid --profile '{o}'")),
    };
    let orientation: Option<u16> = a.parsed(&["--orientation"])?;
    let out = match a.positionals()?.as_slice() {
        [o] => o.clone(),
        _ => return Err("give exactly one output path".into()),
    };
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 200_000_000 {
        return Err("dimensions must be positive and at most 200 MP".into());
    }

    let mut img = photo_like(width, height, seed);
    if bits == 8 {
        img = img.to_8bit();
    } else if bits != 16 {
        return Err("--bits must be 8 or 16".into());
    }
    if gray {
        img = img.to_gray();
    }
    let opts = TiffOptions {
        compression,
        predictor,
        icc: icc.map(<[u8]>::to_vec),
        xmp: None,
        orientation,
    };
    let bytes = encode_tiff(&img, &opts).map_err(|e| format!("TIFF encoding failed: {e}"))?;
    std::fs::write(&out, &bytes).map_err(|e| format!("cannot write {out}: {e}"))?;
    eprintln!(
        "wrote {out}: {width}×{height}, {bits}-bit, {:.1} MB",
        bytes.len() as f64 / 1e6
    );
    Ok(ExitCode::SUCCESS)
}
