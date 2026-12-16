# Benchmarks

Measured 2026-12-15 on an Apple Silicon laptop (10 cores, 32 GB), macOS,
Rust 1.100.1, Node 26 (V8, the engine of Chrome/Edge). The machine was not
idle for every run (other builds were running); treat timings as ±20 %.
Reproduce with `make bench` and `scripts/bench-wasm.mjs`.

**Fair comparison.** Reducing a 144 MB uncompressed TIFF to a 5 MB JPEG is
expected of any JPEG encoder and says nothing about efficiency. The
comparisons below are between JPEG encoders **at equal measured quality**
(SSIMULACRA2 against the 16-bit source), using the same chroma subsampling,
computed **per image** and only then aggregated.

## Method (`pixelpareto bench --suite pareto`)

Encoders, each run as its own process on a temporary PPM of the image
(in one temporary directory, removed when the run ends):

| encoder | invocation | input |
|---|---|---|
| zenjpeg balanced / fast | `pixelpareto bench-encode` (`convert`'s encoder settings: progressive "standard", AQ on) | 16-bit |
| Google jpegli | `cjpegli IN OUT -q Q --chroma_subsampling=444\|420` (defaults: progressive level 2, AQ) | 16-bit PPM |
| MozJPEG | `cjpeg -quality Q -sample 1x1\|2x2` (defaults: progressive, trellis, optimized Huffman) | 8-bit rounding |
| libjpeg-turbo | `cjpeg -quality Q -optimize -progressive -sample 1x1\|2x2` | 8-bit rounding |

- **Sweep:** qualities 60, 65, 70, 75, 80, 84, 87, 90, 92, 94, 96, 98 for
  every encoder (quality numbers mean different things in each encoder;
  only the measured score matters).
- **Score:** SSIMULACRA2 of the JPEG decoded to 8 bits (zenjpeg's decoder by
  default, libjpeg-turbo's `djpeg` with `--decoder djpeg`) against the
  16-bit reference (8-bit sources: the 8-bit values).
- **Per image:** each encoder's points are reduced to the rate–quality
  frontier (more bits must buy a higher score), log(bits per pixel) is
  interpolated linearly in SSIMULACRA2, and the Bjøntegaard delta rate is
  the mean log-rate difference over the score range both encoders cover on
  that image (at least 2 SSIMULACRA2 points wide; `--range LO:HI` narrows
  it), as a percent.
  Negative = the first encoder needs fewer bytes at equal score.
  Piecewise-linear interpolation instead of the classic cubic fit: with 12
  points per curve it is accurate and cannot overshoot.
- **Aggregate over images:** median, mean, 10th/90th percentiles,
  percentile-bootstrap 95 % confidence intervals of median and mean (10,000
  resamples of the images, fixed seed), share of images won and lost, and
  the worst single image.
- **Cost:** wall time per encoder process (including reading its PPM
  input and ~20 ms process start, which dominates on sub-megapixel images),
  CPU time and peak resident memory from `/usr/bin/time` (Unix only).
  zenjpeg's peak memory here includes holding the 16-bit input.
- **Outputs** in `--out` (default `bench-results/`, git-ignored;
  `points.csv` and `images.csv` are saved after every image, so a failed
  run can still be re-analyzed with `--points`):
  `summary.md` (no file names; safe to share for private photos),
  `points.csv` (every encode), `bdrate.csv` (every image × comparison),
  `images.csv` (index → file name: keep it private for private photos).

Which zenjpeg trellis runs depends on image size (see "Encode speed"): below
≈22 MP at 4:4:4 (all public-corpus images, and 4:2:0 up to ≈44 MP) zenjpeg
uses its newer two-pass rate-distortion trellis; 24 MP 4:4:4 camera exports
use the older single-pass trellis. Results on small public images therefore
do not carry over one-to-one to 24 MP exports; the synthetic 24 MP run
below covers that path.

### Running it

Tools: `cjpeg`/`djpeg` from libjpeg-turbo (most package managers), MozJPEG
(Homebrew `mozjpeg` is keg-only: put `$(brew --prefix mozjpeg)/bin` on
`PATH` or pass `--mozjpeg`), and `cjpegli` (build
[google/jpegli](https://github.com/google/jpegli): `cmake -B build -G Ninja
-DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF && ninja -C build cjpegli`,
then `--cjpegli build/tools/cjpegli`). A missing encoder is skipped and the
report says so. MozJPEG and libjpeg-turbo both name their tool `cjpeg`; the
suite tells them apart by `cjpeg -version`.

```bash
# Public corpus: Kodak (24) + CLIC 2020 professional validation (41), checksummed
scripts/download-corpus.sh
cargo run --release -p pixelpareto-cli -- bench --suite pareto --images corpus

# Your own photos (TIFF/PNG, searched recursively; nothing is copied or uploaded)
cargo run --release -p pixelpareto-cli -- bench --suite pareto --images ~/Pictures/exports-copy \
    --out bench-results/private
```

Keep `--out` inside the git-ignored `bench-results/`, and use a separate
folder per run: a new run overwrites `points.csv` there after its first
image. Images are scored as sRGB code values: for Adobe RGB or ProPhoto
exports the comparison stays fair across encoders, but the absolute scores
are approximate (the app's `--to-srgb` conversion is not applied).
For private photos, publish only `summary.md` (aggregates, no file names);
`images.csv`, `points.csv` and `bdrate.csv` identify images by index and
`images.csv` maps indices to file names.

To compare another zenjpeg build, e.g. the SIMD trellis fork, build it in a
scratch copy of this repository (the patch rewrites `Cargo.lock`) and pass
it as an extra encoder:

```bash
git clone --depth 1 --branch perf/ac-trellis-simd-v2 https://github.com/georg-jung/zenjpeg /tmp/zenjpeg-simd
mkdir -p /tmp/pp-simd && cp -R Cargo.toml Cargo.lock rust-toolchain.toml crates assets /tmp/pp-simd/
(cd /tmp/pp-simd && cargo build --release -p pixelpareto-cli \
  --config 'patch.crates-io.zenjpeg.path="/tmp/zenjpeg-simd/zenjpeg"')
pixelpareto bench --suite pareto --images DIR \
  --zenjpeg-alt /tmp/pp-simd/target/release/pixelpareto --zenjpeg-alt-label "zenjpeg SIMD"
```

Its output is byte-identical to stock zenjpeg, so only the cost table
differs; and only where the legacy trellis runs (24 MP 4:4:4).

## Public corpus: zenjpeg vs jpegli, MozJPEG, libjpeg-turbo

65 photographs: Kodak (24, 768×512 or 512×768) and CLIC 2020 professional
validation (41, 0.2–2.8 MP, mean 2.2 MP), all 8-bit sRGB PNG, from
`scripts/download-corpus.sh`. Scored with zenjpeg's decoder (the default;
see the `djpeg` cross-check below).
Encoders: zenjpeg 0.9.0 (PixelPareto 0.1.0), cjpegli built from
google/jpegli `c7d342c` (2026-11-18), MozJPEG 4.1.5, libjpeg-turbo 3.2.1.
Per-image BD-rate over the score range both encoders cover (median range
SSIMULACRA2 ≈ 70–92 at 4:4:4, 68–90 at 4:2:0). Negative = the first
encoder needs fewer bytes for the same SSIMULACRA2.

| comparison | median | 95 % CI (median) | P10 … P90 | images won | worst image |
|---|---:|---:|---:|---:|---:|
| zenjpeg balanced vs **jpegli**, 4:4:4 | **−5.0 %** | −5.8 … −4.3 % | −8.8 … −3.0 % | 65 / 65 | −1.1 % |
| zenjpeg balanced vs **MozJPEG**, 4:4:4 | **−19.7 %** | −20.9 … −18.3 % | −24.7 … −14.4 % | 65 / 65 | −7.4 % |
| zenjpeg balanced vs libjpeg-turbo, 4:4:4 | −16.3 % | −17.3 … −14.9 % | −21.1 … −12.6 % | 65 / 65 | −8.4 % |
| zenjpeg balanced vs jpegli, 4:2:0 | −5.8 % | −6.9 … −5.1 % | −9.7 … −3.6 % | 65 / 65 | −2.3 % |
| zenjpeg balanced vs MozJPEG, 4:2:0 | −9.6 % | −10.2 … −9.1 % | −12.8 … −7.3 % | 65 / 65 | −2.1 % |
| zenjpeg balanced vs libjpeg-turbo, 4:2:0 | −16.6 % | −17.9 … −15.0 % | −21.8 … −12.5 % | 65 / 65 | −10.3 % |
| zenjpeg fast vs jpegli, 4:4:4 | −0.3 % | −0.4 … −0.3 % | −1.0 … 0.0 % | 58 / 65 | +0.6 % |
| zenjpeg fast vs balanced, 4:4:4 | +4.8 % | +4.0 … +5.6 % | +2.7 … +9.1 % | 0 / 65 | +13.6 % |
| jpegli vs libjpeg-turbo, 4:4:4 | −13.0 % | −14.5 … −9.7 % | −19.5 … −6.6 % | 64 / 65 | +3.7 % |
| MozJPEG vs libjpeg-turbo, 4:4:4 | +2.5 % | +1.4 … +3.8 % | −3.1 … +8.9 % | 17 / 65 | +14.5 % |
| MozJPEG vs libjpeg-turbo, 4:2:0 | −8.8 % | −10.4 … −7.0 % | −13.7 … −3.5 % | 65 / 65 | −0.9 % |

Means are within 0.7 points of the medians (full table, with mean CIs:
`bench-results/summary.md` after a run). Restricted to the high-quality
range photographers export at (`--range 80:92`, re-analyzed from the same
measurements with `--points`), zenjpeg balanced is −5.8 % vs jpegli
(CI −6.4 … −4.6 %, worst image −1.8 %), −22.0 % vs MozJPEG and −14.5 % vs
libjpeg-turbo at 4:4:4. The two subsets agree: vs jpegli at 4:4:4 the
median is −4.5 % on Kodak and −5.0 % on CLIC.

Observations:

- **zenjpeg balanced beats jpegli on every image**, by 5–6 % at the median.
  That is its trellis quantization: zenjpeg fast (jpegli's adaptive
  quantization without trellis) is within 0.3 % of jpegli.
- **MozJPEG is not a strong baseline for this metric at 4:4:4**: with its
  defaults (tuned for PSNR-HVS) it needs more bytes than libjpeg-turbo for
  the same SSIMULACRA2 on 74 % of the images, and +8 % above score 80. At
  4:2:0 it saves ~9 % vs libjpeg-turbo. zenjpeg beats it either way.
- **Decoder independence:** scoring with libjpeg-turbo's `djpeg`
  (`--decoder djpeg`) instead of zenjpeg's decoder gave identical per-image
  BD-rates on all 24 Kodak images (all encoders, both chroma modes).
- **Metric cross-check:** fast-ssim2 (used here) and libjxl's reference
  `ssimulacra2` tool agreed within 0.09 points on 44 JPEGs of four Kodak
  images (libjpeg-turbo q60–95, jpegli, MozJPEG and zenjpeg at q90, 4:4:4
  and 4:2:0), checked with the hidden `pixelpareto bench-score REF JPEG`.
- These are 8-bit sources below 3 MP: jpegli and zenjpeg read them as
  16-bit PPM, but the values carry only 8 bits, so any gain from 16-bit
  input precision is not exercised, nor is zenjpeg's 24 MP 4:4:4 trellis
  path. The synthetic 24 MP run below covers both.

Encode cost on this corpus (each encoder as a process; wall time includes
~20 ms process start, so it overstates small-image cost): median CPU time
per megapixel zenjpeg balanced 102 ms (4:4:4) / 75 ms (4:2:0), zenjpeg fast
25 ms, jpegli 29 / 25 ms, MozJPEG 200 / 127 ms, libjpeg-turbo 29 / 25 ms.
The run overlapped with the 24 MP run below and with builds, and
`/usr/bin/time` counts CPU in 10 ms ticks (25 ms/MP on a Kodak image), so
these figures only rank the encoders roughly.

## Synthetic 24 MP 16-bit images

Three `pixelpareto gen-fixture --compression none --seed 1|2|3` images
(6000×4000, 16-bit sRGB TIFF), so 24 MP 4:4:4 runs zenjpeg's legacy trellis
like real camera exports, plus the SIMD fork build (`--zenjpeg-alt`).
Only three images: per-image spread and CIs are not meaningful here.

| comparison (median of 3) | 4:4:4 | 4:2:0 |
|---|---:|---:|
| zenjpeg balanced vs jpegli | −4.3 % | −4.1 % |
| zenjpeg balanced vs MozJPEG | −21.1 % | −10.7 % |
| zenjpeg balanced vs libjpeg-turbo | −25.7 % | −24.3 % |
| zenjpeg fast vs jpegli | −0.6 % | −0.9 % |
| zenjpeg SIMD fork vs stock | 0.0 % (byte-identical) | 0.0 % |
| jpegli vs libjpeg-turbo | −23.4 % | −22.9 % |
| MozJPEG vs libjpeg-turbo | −7.2 % | −15.6 % |

(Score range compared: ≈68–87 at 4:4:4, but only ≈60–72 at 4:2:0: hard
saturated synthetic edges cost 4:2:0 far more than photos do.)

Cost per 24 MP encode as a process, reading a 144 MB (16-bit) or 72 MB
(8-bit) PPM; medians over the sweep (q60–98). The machine was heavily
loaded (the corpus run and unrelated builds), so the times are ~2–3×
the quiet-machine figures in "Encode speed" and only rank the encoders
roughly; peak memory is unaffected:

| encoder, 4:4:4 | wall ms/MP | CPU ms/MP | peak RSS |
|---|---:|---:|---:|
| zenjpeg balanced | 81 | 72 | 327 MB |
| zenjpeg balanced, SIMD fork | 71 | 59 | 328 MB |
| zenjpeg fast | 32 | 27 | 318 MB |
| jpegli (16-bit input) | 31 | 29 | 450 MB |
| MozJPEG | 139 | 131 | 299 MB |
| libjpeg-turbo | 28 | 22 | 146 MB |

zenjpeg's peak includes its 16-bit input copy (144 MB), which
`bench-encode` keeps for the whole encode (the app's `convert` releases it
before the encoder's final pass); jpegli holds a float image. For the SIMD
fork's speed, use the quiet-machine measurements in "Trellis paths
compared", not this table.

## Presets: operating points on real 24 MP exports

Measured 2026-12-15 to choose the web app's presets (docs/ux.md,
decisions.md #17). Twelve of the maintainer's own Lightroom Classic exports
(24 MP, 16-bit sRGB TIFF; private, aggregates only) and the 65-image public
corpus. Progressive "standard", AQ on; SSIMULACRA2 against the 16-bit
source. The machine was loaded (load average 7–50): read times as ratios.
At 24 MP, balanced 4:4:4 runs zenjpeg's single-pass trellis and balanced
4:2:0 its rate-distortion trellis; fast has no trellis.

| settings | SSIMULACRA2 median (P10) | bpp | MB per 24 MP | encode, native s |
|---|---:|---:|---:|---:|
| Q78 4:2:0 fast / balanced | 74.9 (72.4) / **76.6 (75.4)** | 0.755 / 0.790 | 2.26 / **2.37** | 0.41 / 1.00 |
| Q84 4:2:0 balanced | 78.8 (77.4) | 0.942 | 2.83 | 1.36 |
| Q85 4:4:4 fast / balanced | 80.4 (79.1) / 81.6 (79.9) | 1.097 / 1.165 | 3.29 / 3.50 | 0.64 / 2.08 |
| Q87 4:4:4 fast / balanced | 81.4 (80.1) / **82.3 (80.5)** | 1.200 / 1.271 | 3.60 / **3.81** | 0.56 / 2.37 |
| Q90 4:4:4 fast / balanced | 83.6 (82.0) / 84.1 (83.0) | 1.414 / 1.493 | 4.24 / 4.48 | 0.55 / 2.74 |
| Q92 4:4:4 balanced | 85.6 (84.6) | 1.728 | 5.19 | 2.77 |
| Q95 4:4:4 fast / balanced | 87.0 (86.0) / **87.4 (86.2)** | 2.151 / 2.262 | 6.45 / **6.79** | 0.68 / 4.28 |
| Q95 4:4:4 balanced + scan search | 87.4 (86.2) | 2.247 | 6.74 | 10.22 |

Bold: the chosen presets (Smaller files, Balanced, Extra detail).

- **Fast vs balanced at equal score** (per image, log size interpolated
  against the score): at 24 MP 4:4:4 fast needs only +1–3 % more bytes
  (median; balanced runs the single-pass trellis there), on the small corpus
  images +4–6 %; at 4:2:0 about +6 % on both. Fast Q87 matches balanced Q85
  in score at +2.6 % bytes and is about 2.5× faster in the browser.
- **Chroma**: 4:2:0 is more efficient below SSIMULACRA2 ≈ 81.5 (4:4:4
  needs +5–16 % around Q78), they break even at ≈ 81.5–82.5, 4:4:4 wins
  above. Q84 4:2:0 → Q85 4:4:4 (the auto switch) is +2.7 points for +24 %
  bytes.
- **Progressive scan search** saves 0.3–0.7 % at the same score for about
  2.5× the encode time.
- **Browser time per photo** (WASM, Node 26, fresh instance, loaded
  machine): Q78 4:2:0 balanced ≈ 2 s, Q87 4:4:4 fast ≈ 1.3 s, Q85–87 4:4:4
  balanced ≈ 3–4 s, Q95 4:4:4 balanced ≈ 4–5 s. Quality measurement then
  added about 45 s per 24 MP photo in the plain SIMD128 build (≈ 95 % of a
  measured batch); the relaxed-SIMD build now takes about 8 s ("Quality
  measurement in WASM" below; Safari still gets the slow build).

### Size & detail scale, and the Q80–Q87 gap (2026-12-16)

Same 12 exports, zenjpeg 0.9.0, progressive standard, AQ on; quality and
size only (they don't depend on machine load). "vs Balanced" is the median
over images of each photo's size relative to Balanced (Q87 4:4:4,
balanced effort).

| stop (balanced effort) | SSIMULACRA2 median (P10) | MB per 24 MP | vs Balanced |
|---|---:|---:|---:|
| Minimum: Q70 4:2:0 | 73.2 (71.7) | 1.98 | −49 % |
| Smaller files: Q78 4:2:0 | 76.6 (75.4) | 2.37 | −38 % |
| Q82 4:2:0 | 78.2 (76.7) | 2.64 | −31 % |
| **Balanced: Q87 4:4:4** | **82.3 (80.5)** | **3.81** | — |
| Q90 4:4:4 | 84.1 (83.0) | 4.48 | +18 % |
| Extra detail: Q95 4:4:4 | 87.4 (86.2) | 6.79 | +81 % |
| Maximum: Q98 4:4:4 | 89.4 (88.2) | 10.50 | +183 % |

The app shows these sizes rounded and derives its "N % smaller/larger than
Balanced" from the MB column (ratio of medians), so it says −48 %, −38 %,
−31 %, +18 %, +78 % and +176 %; the column above is the median of each
photo's own ratio.

- **Chroma** (equal score, per photo): 4:2:0 is 4–5 % smaller below
  SSIMULACRA2 ≈ 79; from 79 to 82 the two are within noise (median −1.2 to
  −0.2 %). Q82 4:4:4 (80.6, 3.13 MB) is a 4:4:4 sweet spot but not a
  "smaller" point: Q82 4:2:0 reaches 78.2 about 5 % cheaper.
- **Around Balanced** (SSIMULACRA2 ≈ 82) all families are within ≈2 %:
  balanced 4:2:0 needs Q≈89 (−1.2 % size), balanced 4:4:4 Q≈86.2, fast
  4:4:4 Q≈88 (+2 %). Sizes at a score are interpolated per photo along
  each family's quality sweep. The 4:2:0 sweep ends at Q90, and on 4 of
  the 12 photos even Q90 4:2:0 stays below 82, so the 4:2:0 figure covers
  only 8 photos; the 4:4:4 sweep (up to Q98) reaches 82 on all 12. This
  says which photos can be compared, not that every photo scores ≥ 82 at
  Balanced: Q87 4:4:4 has a median of 82.3 and a P10 of 80.5.
- **Fast vs balanced** at equal score: +1.5 % size at Q87 4:4:4 (P10..P90
  +0.7..+3.0 %), +2.6..+5.2 % at 4:2:0. Fast needs Q≈88.3 to match
  balanced Q87. Natively fast encodes in about 0.24× the time at Q85–87
  4:4:4 (interleaved runs on a busy machine; ratios only).

## Real Lightroom exports (earlier method)

These numbers predate the per-image suite: scores and sizes were averaged
over the four images before comparing, and only libjpeg-turbo was
measured. Re-running the current suite on the maintainer's private exports
(`--images <dir>`, publishing only `summary.md`) is still to do.

Four of the maintainer's own 24 MP (6000×4000) Lightroom Classic exports:
16-bit uncompressed sRGB TIFF from a full-frame camera. The images are
private and not in the repository; run the same analysis on your own
exports with `pixelpareto bench --suite pareto --images <dir>`.

Bits per pixel at equal SSIMULACRA2, zenjpeg vs libjpeg-turbo with the same
chroma subsampling (negative = zenjpeg smaller):

| zenjpeg | SSIMULACRA2 | zenjpeg bpp | libjpeg-turbo bpp | difference |
|---|---:|---:|---:|---:|
| balanced, 4:4:4 | 76.8 | 1.010 | 1.223 | −17.5 % |
| balanced, 4:4:4 | 80.8 | 1.300 | 1.502 | −13.4 % |
| balanced, 4:4:4 | 84.8 | 1.767 | 2.071 | −14.7 % |
| balanced, 4:4:4 | 88.9 | 2.866 | 3.270 | −12.3 % |
| balanced, 4:2:0 | 74.5 | 0.840 | 1.027 | −18.2 % |
| balanced, 4:2:0 | 83.2 | 1.516 | 1.736 | −12.7 % |
| balanced, 4:2:0 | 87.6 | 2.469 | 2.737 | −9.8 % |
| fast, 4:4:4 | 76.7 | 1.036 | 1.221 | −15.2 % |
| fast, 4:4:4 | 84.6 | 1.785 | 2.033 | −12.2 % |
| fast, 4:4:4 | 88.5 | 2.803 | 3.091 | −9.3 % |

Default settings (quality 90, 4:4:4, balanced): SSIMULACRA2 84.9, 1.78 bpp
(~5.3 MB per 24 MP photo on this set). Across all 12 exports the mean was
144 MB → 4.45 MB at SSIMULACRA2 82.5–87.0 (the Pareto table above uses
four of these twelve).

Observations:

- zenjpeg's advantage over libjpeg-turbo is smaller on real photos
  (9–18 %) than on synthetic content (20–29 %), consistent with the ~28 %
  jpegli reported from a human study at its high-quality setting.
- Balanced vs fast: ~2–3 % fewer bits at equal score.
- 4:2:0 vs 4:4:4 at equal SSIMULACRA2: 4:2:0 needs ~2.6 % fewer bits on this
  set; the human study points the other way above quality 85 (see
  decisions.md #4).
- zenjpeg's `HybridMaxCompression` was byte-identical to balanced at 4:4:4
  on these 24 MP images (decisions.md #5), so it is not offered.

## Synthetic photo-like images

Three deterministic 3000×2000 16-bit images (`synth::photo_like`: smooth sky
gradient, 1/f-textured terrain with busy and calm regions, skin-tone ramp,
saturated patches, a thin wire, low-ISO noise). Synthetic content is a
stress test, not a substitute for photos: hard saturated edges penalize
4:2:0 far more than typical photos do.

| zenjpeg configuration | vs libjpeg-turbo at equal SSIMULACRA2 (same chroma) |
|---|---|
| balanced (default), 4:4:4 | −24 % to −28 % bytes |
| max, 4:4:4 | −25 % to −29 % bytes |
| fast, 4:4:4 | −20 % to −22 % bytes |
| balanced, 4:2:0 | −16 % to −28 % bytes |

## Encode speed

Native, single thread, 24 MP 16-bit synthetic image, encode only:

| configuration | time |
|---|---:|
| q90 4:4:4, balanced (earlier default) | 0.5–0.7 s |
| q90 4:4:4, fast | 0.21 s |
| q90 4:4:4, progressive search | 1.9–2.4 s |
| q90 4:4:4, sequential | 0.5–0.7 s |
| quality measurement (decode + PSNR + SSIMULACRA2) | 1.7 s |

Encode stage only, one real 24 MP 16-bit export, single thread
(quiet machine):

| | fast | balanced (default) |
|---|---:|---:|
| native (arm64) | 0.28 s | 1.47 s |
| WASM SIMD128 in V8 (Node 26) | 0.57 s | 2.10 s |

Full conversion in WASM including decode (uncompressed TIFF: 12 ms) and
metadata (2 ms) adds little. Throughput scales with Web Workers (one photo
each): on 10 cores, 4 workers delivered 3.5× the single-worker rate
(1.69 photos/s). With 5–6 workers a batch of 300 photos at default
settings takes roughly 2–3 minutes. Quality measurement adds ~1.7 s native
per 24 MP photo; in WASM see below.

Headroom (analysis with Gemini 4 Neon, verified where noted): ~70 % of
balanced WASM time is zenjpeg's scalar AC trellis. On 24 MP 4:4:4 its
faster rate-distortion trellis is skipped (raw-DCT cap 128 MiB) and an older
implementation runs, which recomputes per-block constants and uses a dense
O(n²) lookback. Measured with the fork branch `perf/ac-trellis-simd-v2`
(exact SIMD on zenjpeg v0.9.1, byte-identical output): the balanced 4:4:4
encode of a 24 MP image gets ~1.5× (q85) to ~1.9× (q95) faster natively
(0.36–0.69 s instead of 0.55–1.51 s on three images) and 1.40–1.93× in
WASM, ~1.2× faster than the earlier prototype `perf/ac-trellis-simd`;
details in `docs/upstream.md`. Also upstream: adaptive quantization is computed and
then discarded in that path (verified: byte-identical output with AQ off).

The cap is on raw DCT data (128 bytes per block): it is exceeded above
≈22 MP at 4:4:4 and ≈44 MP at 4:2:0. Smaller images, including the
synthetic 3000×2000 sweeps above and 24 MP at 4:2:0, use zenjpeg's newer
two-pass rate-distortion trellis with AQ; 24 MP 4:4:4 uses the older one.
Compare 4:4:4 and 4:2:0 results with that in mind.

Wide-gamut → sRGB conversion (24 MP, 16-bit ProPhoto, matrix/TRC path):
0.17 s native, 0.42 s WASM, converted in place (no second pixel buffer).

### Trellis paths compared (fork SIMD vs zenjpeg's newer trellis)

Measured 2026-12-15, native arm64, single thread, balanced effort, encode
stage only; four of the twelve real 24 MP exports (mean per photo).
Builds with identical output timed within 1.3 % of each other, and the
SIMD trellis was faster than the newer one on every photo at every
quality. Four encoder builds:

- **stock**: zenjpeg 0.9.0 from crates.io (what PixelPareto ships).
- **newer**: 0.9.0 with `MAX_RDO_RAW_DCT_BYTES` raised to 1 GiB, so the
  newer two-pass rate-distortion trellis also runs at 24 MP 4:4:4.
- **SIMD**: the fork branch `perf/ac-trellis-simd` (legacy trellis with
  exact SIMD; byte-identical to stock).
- **SIMD forced**: that branch with the cap set to 0, so the legacy SIMD
  trellis runs at 4:2:0 too (scratch experiment, not on any branch).

4:4:4 (24 MP exceeds the cap, so stock and SIMD run the legacy trellis):

| quality | stock | newer | SIMD | SIMD vs newer |
|---|---:|---:|---:|---:|
| q85 | 862 ms · 3.805 MB · 81.82 | 804 ms · 3.794 MB · 81.90 | 592 ms | 1.36× faster |
| q90 | 1062 ms · 4.880 MB · 84.55 | 883 ms · 4.890 MB · 84.65 | 683 ms | 1.29× faster |
| q95 | 1489 ms · 7.338 MB · 87.58 | 1082 ms · 7.344 MB · 87.63 | 886 ms | 1.22× faster |

(Cells: time · file size · SSIMULACRA2. SIMD output equals stock.)

4:2:0 (24 MP is under the cap, so stock and SIMD already run the newer
trellis):

| quality | newer (SIMD branch; output = stock) | SIMD forced | SIMD forced vs newer |
|---|---:|---:|---:|
| q85 | 529 ms · 3.212 MB · 79.71 | 432 ms · 3.192 MB · 79.50 | 1.22× faster |
| q90 | 609 ms · 4.194 MB · 83.05 | 518 ms · 4.148 MB · 82.85 | 1.18× faster |
| q95 | 787 ms · 6.416 MB · 86.53 | 704 ms · 6.373 MB · 86.44 | 1.12× faster |

Size at equal SSIMULACRA2 (per photo: log file size interpolated linearly
against SSIMULACRA2 through the q85/q90/q95 points; mean log-size
difference over the score range both builds cover, converted to percent;
then averaged over the four photos):

- 4:4:4: the newer trellis needs **0.7 % fewer bytes** than the legacy one
  (per photo −0.2 % to −1.8 %).
- 4:2:0: the legacy SIMD trellis needs **0.8 % more bytes** than the newer
  one (per photo +0.6 % to +1.0 %).

Conclusions:

- At 4:4:4 (the default) the legacy trellis with SIMD is the better trade
  even though compression ranks above speed in this project: it is
  1.22–1.36× as fast as the newer trellis (18–26 % less time) for about
  0.7 % larger files at equal quality, and the newer trellis would need
  ~144 MB more peak memory per worker at 24 MP (raw DCT at 128 bytes per
  block), i.e. fewer parallel workers on memory-limited devices. Either
  option needs a fork, since the cap is a constant. (The newer trellis is
  itself 1.07–1.38× as fast as stock at 4:4:4.)
- At 4:2:0, forcing the legacy SIMD trellis is 1.12–1.22× as fast
  (11–18 % less time) for about 0.8 % larger files at equal quality.
  Compression ranks first, so keep the newer trellis there.
- Four photos is a small sample, and the newer trellis was not timed in
  WASM. The SIMD gain did carry over to WASM (up to 1.57× vs stock; see the
  headroom paragraph above).

## Quality measurement in WASM

Decode + PSNR + SSIMULACRA2 of one 24 MP 16-bit synthetic image
(`gen-fixture`, q90), single thread, Node 26 (V8) on arm64, four rounds of
native / plain / relaxed interleaved (decisions.md #16). Measured
2026-12-15 on a fairly quiet machine (load average 3.5–5.5; native matched
its quiet-machine 1.7 s).

| build | measurement | encode | SSIMULACRA2 |
|---|---:|---:|---:|
| native arm64 CLI | 1.77–1.84 s | 0.67–0.71 s | 81.72769 |
| WASM SIMD128 (before; the build Safari gets) | 18.3–19.1 s | 1.24–1.29 s | 81.76242 |
| WASM SIMD128 + relaxed SIMD (Chrome, Edge, Firefox) | 3.38–3.72 s | 1.17–1.27 s | 81.72769 |

The SIMD128 build spends ~80 % of the measurement in magetypes' software
emulation of fused multiply-add inside fast-ssim2's recursive Gaussian and
XYB conversion. The relaxed build uses the hardware instruction: 5.3×
faster, about 2× native, and its scores, PSNR and JPEG bytes are identical
to native (8 images; decisions.md #16). Encoding speed is the same in both
builds. With measurement on, a conversion takes about 3× as long with
relaxed SIMD and about 12× without. Multiplying and adding without fusing
would be as fast but lowers SSIMULACRA2 by 0.1–0.9 points. (Under heavy
load, load average 8–18, the same runs took 46–54 s, 7.4–9.4 s and 5.3 s:
the ~45 s per photo reported earlier was the plain build on a loaded
machine.)

## TIFF decode

Measured 2026-12-15 on the same machine, under load (load average 9–15),
so before and after runs were interleaved. Input: synthetic 6000×4000
16-bit RGB (`photo_like`), ZIP (zlib level 6) with the horizontal
predictor, 28 rows per strip: 115 MB, 80 % of the uncompressed size.
Lightroom's ZIP exports of real 24 MP photos are 80–110 MB. Reproduce
with `pixelpareto bench --suite decode` (native: median of `decode()`)
and `node scripts/bench-wasm.mjs <wasm> <zip.tif> 1 3 '{"effort":"fast"}'`
on a `gen-fixture --compression zip` file (WASM: mean of the pipeline's
decode stage, column "decode ms"). "Before" is the same build with the
fast path disabled.

| ZIP + predictor, 24 MP 16-bit | before | after |
|---|---:|---:|
| native arm64, single thread | 1.08–1.11 s | 0.77–0.78 s |
| WASM SIMD128 in V8 (Node 26) | 1.35–1.45 s | 1.03–1.23 s |

Real photos: four of the maintainer's own 24 MP Lightroom exports (16-bit,
uncompressed), re-saved by libtiff as ZIP + predictor (`tiffcp -c zip:2`,
default, 32-row and single-strip layouts; 109–126 MB): all twelve decode
to exactly the samples of the uncompressed originals, in 0.70–0.86 s
native against 0.93–1.27 s for the `tiff` crate's `read_image` alone.

For comparison: uncompressed 8–12 ms native, 20 ms WASM; LZW + predictor
(unchanged, still the `tiff` crate) ~1.75 s native, ~2.2 s WASM. A whole
WASM conversion at fast effort went from 2.6–2.8 s to 2.3–2.65 s per
photo; peak memory is unchanged (453 MB).

Where the time went before (native): inflate through flate2's streaming
reader 0.86–0.98 s, the `tiff` crate's byte-wise predictor 0.08–0.17 s,
and per-strip reader setup and copies the rest. The fast path
(decisions.md #12) removes the copies and replaces the predictor with a
plain `u16` loop (19–39 ms native, 37–40 ms WASM). Inflate remains, and
it is the floor: on literal-heavy 16-bit data every pure-Rust inflater
needs roughly one table lookup per output byte. Inflate alone into the
final buffer, per strip (scratch harness, same 143 strips; flate2 streams
through its window and copies out, zune-inflate returns a `Vec` that is
copied):

| inflater | native | WASM |
|---|---:|---:|
| flate2 `ZlibDecoder` (miniz_oxide 0.9, what the `tiff` crate uses) | 0.86–0.98 s | 1.25 s |
| miniz_oxide 0.8 core, non-wrapping output | 0.88–0.96 s | 2.4–3.0 s |
| **fdeflate 0.3 (chosen)** | 0.70–0.76 s | 0.95–1.04 s |
| zlib-rs 0.6 | 0.79–0.86 s | 0.97–0.98 s |
| zune-inflate 0.2 (returns a `Vec`, plus a copy) | 0.60–0.77 s | 1.7–2.1 s |

Skipping fdeflate's Adler-32 check would save another ~5 %; it stays on.
Multithreaded strip decoding would cut single-photo latency natively but
not batch throughput, which already uses every core (one photo per job or
worker), and WASM has no threads.

## Memory

Peak WebAssembly memory of one conversion: 322 MiB for an uncompressed
24 MP 16-bit export (144 MB file) on a fresh instance; the web app runs
every file on a fresh worker and admits files by estimated memory
(decisions.md #13).
