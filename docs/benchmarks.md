# Benchmarks

Measured 2026-12-15 on an Apple Silicon laptop (10 cores, 32 GB), macOS,
Rust 1.100.1, Node 26 (V8, the engine of Chrome/Edge). The machine was not
idle for every run (other builds were running); treat timings as ±20 %.
Reproduce with `make bench` and `scripts/bench-wasm.mjs`.

**Fair comparison.** Reducing a 144 MB uncompressed TIFF to a 5 MB JPEG is
expected of any JPEG encoder and says nothing about efficiency. The
comparisons below are between JPEG encoders **at equal measured quality**
(SSIMULACRA2 against the 16-bit source), using the same chroma subsampling.
libjpeg-turbo (`cjpeg -optimize -progressive`, the usual "conventional
JPEG") receives the 8-bit rounding of the same image, since it cannot take
16-bit input.

## Real Lightroom exports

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
| q90 4:4:4, balanced (default) | 0.5–0.7 s |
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
per 24 MP photo.

Headroom (analysis with Gemini 4 Neon, verified where noted): ~70 % of
balanced WASM time is zenjpeg's scalar AC trellis. On 24 MP 4:4:4 its
faster rate-distortion trellis is skipped (raw-DCT cap 128 MiB) and an older
implementation runs, which recomputes per-block constants and uses a dense
O(n²) lookback. Measured with prototypes on a fork (scalar cleanup plus
exact SIMD, byte-identical output): the whole balanced 4:4:4 encode gets
1.55–1.69× faster natively (q90–q95; 1.46× at q85) and up to 1.57× in
WASM; details in `docs/upstream.md`. Also upstream: adaptive quantization is computed and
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

Peak WebAssembly memory of one conversion: 322 MiB (~340 MB) for an
uncompressed 24 MP 16-bit export (144 MB file) on a fresh instance, after
releasing the decoded pixels before the encoder's final pass. A reused
instance grows to ~470 MB through fragmentation (was 556 MB before that
release). WASM memory is never returned while a worker lives, so the web app
converts every file on a fresh worker and admits files by estimated memory
(decisions.md #12).
