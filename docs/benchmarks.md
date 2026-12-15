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
1.55–1.69× faster natively and up to 1.57× in WASM; details in
`docs/upstream.md`. Also upstream: adaptive quantization is computed and
then discarded in that path (verified: byte-identical output with AQ off).

The cap is on raw DCT data (128 bytes per block): it is exceeded above
≈22 MP at 4:4:4 and ≈44 MP at 4:2:0. Smaller images, including the
synthetic 3000×2000 sweeps above and 24 MP at 4:2:0, use zenjpeg's newer
two-pass rate-distortion trellis with AQ; 24 MP 4:4:4 uses the older one.
Compare 4:4:4 and 4:2:0 results with that in mind.

Wide-gamut → sRGB conversion (24 MP, 16-bit ProPhoto, matrix/TRC path):
0.17 s native, 0.42 s WASM, converted in place (no second pixel buffer).

## Memory

Peak WebAssembly memory per worker: ~470 MB for an uncompressed 24 MP
16-bit Lightroom export (144 MB file), after releasing the decoded pixels
before the encoder's final pass (was 556 MB). WASM
memory is never returned while a worker lives, so the web app sizes its pool
from `navigator.deviceMemory` and core count.
