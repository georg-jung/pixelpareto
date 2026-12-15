//! `pixelpareto` command-line interface.
//!
//! Shares the exact conversion pipeline and naming rules with the web app.

mod args;
mod bench;
mod convert;
mod fixture;

use std::process::ExitCode;

const HELP: &str = "\
pixelpareto — perceptually optimized JPEGs from photographic TIFF/PNG files

USAGE:
    pixelpareto convert [OPTIONS] <DIR|FILE>...
    pixelpareto gen-fixture [OPTIONS] <OUT.tif>
    pixelpareto bench [OPTIONS]

CONVERT OPTIONS:
    -q, --quality <1-100>        Quality on zenjpeg's jpegli scale [default: 87]
        --chroma <auto|444|422|420>  auto: 4:4:4 from quality 85  [default: auto]
        --progressive <search|standard|sequential> [default: standard]
        --effort <fast|balanced>             [default: balanced]
        --no-aq                  Disable adaptive quantization (research; no effect
                                 at balanced effort above ~22 MP at 4:4:4)
        --to-srgb                Convert wide-gamut sources to sRGB
        --settings <FILE>        Settings JSON (same format as the web app)
        --measure                Report PSNR and SSIMULACRA2
        --target <30-99>         Smallest JPEG reaching this SSIMULACRA2 (slow:
                                 several encodes per image)
        --existing <skip|keep-both|replace>       [default: skip]
    -r, --recursive              Include subdirectories
    -j, --jobs <N>               Parallel conversions [default: CPU count, max 8]
        --keep-location          Keep GPS/location metadata (off by default)
        --report <FILE>          Write a JSON report of all conversions
        --dry-run                Show the plan without converting

GEN-FIXTURE OPTIONS:
        --width <N>  --height <N>   [default: 6000 × 4000]
        --seed <N>                  [default: 1]
        --bits <8|16>               [default: 16]
        --compression <none|lzw|zip|packbits> [default: zip]
        --no-predictor
        --gray
        --profile <srgb|p3|adobe|prophoto|none> [default: srgb]
        --orientation <1-8>

BENCH OPTIONS:
        --width <N> --height <N>    [default: 6000 × 4000]
        --runs <N>                  Timing runs per configuration [default: 3]
        --suite <speed|decode|pareto|chroma|all> [default: all]
        --images <DIR>              TIFF/PNG photos (recursive) for pareto/chroma,
                                    e.g. corpus/ from scripts/download-corpus.sh
        --limit <N>                 Use only the first N images (synthetic: N seeds)
        --qualities <Q,Q,...>       Quality sweep [default: 60,65,70,75,80,84,87,90,92,94,96,98]
        --range <LO:HI>             Compare only this SSIMULACRA2 range
        --decoder <zenjpeg|djpeg>   Decoder for scoring [default: zenjpeg]
        --points <FILE>             Re-analyze a saved points.csv (no encoding)
        --cjpegli <PATH>            jpegli encoder [default: cjpegli on PATH]
        --mozjpeg <PATH>            MozJPEG cjpeg [default: a cjpeg on PATH that
                                    reports mozjpeg]
        --libjpeg-turbo <PATH>      libjpeg-turbo cjpeg [default: from PATH]
        --zenjpeg-alt <PATH>        Another pixelpareto build to compare (e.g. with
                                    a patched zenjpeg)
        --zenjpeg-alt-label <TEXT>  Its name in reports [default: zenjpeg alt]
        --no-external               zenjpeg only
        --out <DIR>                 Write CSV/Markdown results [default: bench-results]
";

fn main() -> ExitCode {
    let mut argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.is_empty() || matches!(argv[0].as_str(), "-h" | "--help" | "help") {
        print!("{HELP}");
        return ExitCode::SUCCESS;
    }
    if argv[0] == "--version" || argv[0] == "-V" {
        println!("pixelpareto {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    let command = argv.remove(0);
    if argv.iter().any(|a| a == "-h" || a == "--help") {
        print!("{HELP}");
        return ExitCode::SUCCESS;
    }
    let result = match command.as_str() {
        "convert" => convert::run(argv),
        "gen-fixture" => fixture::run(argv),
        "bench" => bench::run(argv),
        // Internal: one zenjpeg encode of a PPM, used by `bench` to time and
        // memory-measure zenjpeg like the external encoders.
        "bench-encode" => bench::encoders::bench_encode(argv),
        // Internal: score one JPEG against a reference, as `bench` does.
        "bench-score" => bench::score(argv),
        other => Err(format!(
            "unknown command '{other}'. See `pixelpareto --help`."
        )),
    };
    match result {
        Ok(code) => code,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::from(2)
        }
    }
}
