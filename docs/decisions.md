# Architecture decisions

Short records of decisions that are not obvious from the code. Each says what
was decided, why, and what evidence it rests on. Update a record (or add a
new one) when a decision changes.

## 1. Encoder: zenjpeg, and therefore AGPL-3.0

**Decision.** Encode with [zenjpeg](https://github.com/imazen/zenjpeg) 0.9
(pure Rust). The project is licensed AGPL-3.0-or-later.

**Why.** zenjpeg combines jpegli's perceptual adaptive quantization and
quantization tables (the best human-validated advance in standard JPEG
encoding: Bruse et al. 2024, arXiv 2403.18589, ~28% fewer bits than
libjpeg-turbo at equal human-rated quality around q95) with mozjpeg-style
trellis quantization and progressive scan optimization. It compiles to
`wasm32-unknown-unknown` with SIMD128, has no C dependencies, and accepts
f32 input. Output is ordinary 8-bit Huffman-coded JPEG that every decoder
reads. zenjpeg is `AGPL-3.0-only OR commercial`; using it under the AGPL
requires the combined work to be AGPL-compatible, so the project uses
AGPL-3.0-or-later. Google's C++ jpegli (BSD) would avoid the AGPL but would
need an Emscripten toolchain and lacks trellis optimization.

**Verified (2026-12-15).** WASM build with SIMD128: a real 24 MP 16-bit
export encodes in ~2.2 s in V8 with default settings (0.7 s with fast
effort); see docs/benchmarks.md. Settings that look like knobs were
checked to change output; see `tests/pipeline.rs::every_encoder_setting_changes_the_output`.

**Known zenjpeg pitfalls we avoid.**
- Its 16-bit input layouts are *linear light* (`Rgb16Linear`). Lightroom's
  16-bit TIFFs are gamma-encoded; feeding them there would be wrong. See
  decision 2.
- `encode_from_ycbcr_planar` documents Y as 0–255 but expects all planes
  centered (Y − 128); with the documented convention the output is garbage
  (PSNR 6 dB). We use it with centered planes (decision 2).
- `sharp_yuv`/gamma-aware downsampling had no effect on f32 input in our
  tests. Not exposed.
- Its Extended-XMP splitting cuts packets at byte boundaries, violating XMP
  Part 3. We write all metadata segments ourselves (decision 6).
- `optimization(preset)` is `#[doc(hidden)]`; the encoder adapter
  (`encode.rs`) is the only place that touches it, and tests fail if a
  setting stops having an effect after an update.

## 2. 16-bit precision: code values straight into the DCT

**Decision.** For RGB, convert the stored code values ourselves to planar
f32 YCbCr (JFIF/BT.601 full-range matrix, on 0–255-scaled code values) and
feed zenjpeg's planar encoder; for grayscale, feed `GrayF32Linear` computed
as `srgb_eotf(code_value)` from an exact lookup table (zenjpeg applies the
sRGB OETF internally at f32 precision, inverting it).

**Why.** The encoder sees the source's full 16-bit precision with no 8-bit
intermediate. JPEG's YCbCr transform is defined on code values, so this is
exact for every RGB color space (Adobe RGB, ProPhoto, …); the ICC profile
written into the JPEG says what the code values mean. The planar path also
avoids a transfer-function round trip and zenjpeg's float RGB→YCbCr
converter, which has NEON/AVX2 paths but runs scalar on wasm32.

**Pitfall.** zenjpeg 0.9 documents planar input as Y 0–255 and centered
chroma, but it expects *all* planes centered (Y − 128); the documented
convention produces garbage (PSNR 6 dB).

**Evidence.** Spike on a smooth 16-bit gradient at q90: 60.9 dB PSNR in the
smooth area via full-precision input vs 53.6 dB with 8-bit input (max error
0.8/255 vs 2.2/255) at a slightly smaller file. Planar vs the earlier
RGB-f32 carrier on real 24 MP exports, all chroma modes and both efforts:
bytes within 0.01 %, SSIMULACRA2 within 0.03; encode 15 % faster with fast
effort and 3–6 % with balanced (native and WASM). Regression tests:
`tests/pipeline.rs::sixteen_bit_precision_reaches_the_encoder`,
`gamma_encoded_values_are_preserved_not_reinterpreted`.

**Memory.** When neither measurement nor target search needs the pixels
afterwards, the decoded samples are released before zenjpeg's final
entropy pass (`encode::encode_owned`): peak WASM memory per worker for a
24 MP 16-bit export fell from 556 MB to 469 MB.

## 3. Color: identify profiles by what they do; compact CC0 profiles

**Decision.** Recognize standard color spaces by evaluating what the source
profile does, in f64, against bundled CC0 compact profiles from
[Compact-ICC-Profiles](https://github.com/saucecontrol/Compact-ICC-Profiles):
(a) tone curves on the neutral axis within 1e-3 in code space (≈0.26/255) at
1025 grid points *and every breakpoint of sampled curves*, and (b) every
probe color (per-channel ramps, 9×9×9 cube) displays within ΔE76 0.2
(CIELAB, D50) under both profiles. When equivalent, embed the compact
profile (≈0.4–0.7 KB instead of 3+ KB); otherwise embed the original bytes.
Wide-gamut images always carry their profile, even if the user switched
profiles off.

**Calibration (measured).** Lightroom's embedded "sRGB IEC61966-2.1" vs the
compact sRGB: curves within 1e-4, ΔE ≤ 0.034. moxcms' own sRGB/Adobe
RGB/Display P3 definitions: ΔE ≤ 0.051. An adversarial sRGB profile with
the red primary's X shifted by 157/65536 into green (pure green shows as
21,255,1): ΔE 0.76 — rejected. A 1025-point curve with a 0.0029 bump between
grid points: rejected by the breakpoint check. Comparing in code space
instead fails: pure-gamma curves have unbounded slope near zero, so
invisible linear differences become several code levels.

**Display P3.** We embed the max-correctness `DisplayP3-v2-magic` (red
primary Z = −0.0011, as in Apple's profile that Lightroom embeds), not the
"Compat" variant whose nudged red Z visibly shifts saturated reds.

**Why not moxcms transforms for this.** Measured: moxcms 0.9.3 f32
transforms show up to 0.0015 error for an sRGB→sRGB identity and 0.008
(≈2/255) for ProPhoto→ProPhoto, too coarse for an equivalence test or for a
16-bit "convert to sRGB". Matrix/TRC profiles (all common photo working
spaces) are therefore evaluated and converted with our own f64 math; moxcms
is the fallback for LUT-based profiles only.

**Subtlety found.** The CC0 ProPhoto profile implements the ROMM spec's
linear toe; Adobe's/Lightroom's ProPhoto profile is pure gamma 1.8. They
differ by up to 1.5/255 in deep shadows, so they are *not* treated as
equivalent: a Lightroom ProPhoto export keeps its original profile. Tests:
`color::tests`.

## 4. Automatic chroma subsampling: 4:4:4 from quality 85

**Decision.** `Chroma::Auto` = 4:4:4 at quality ≥ 85, 4:2:0 below.

**Evidence.** The jpegli paper's human pairwise (Elo) study, which measured
jpegli with both 4:4:4 and 4:2:0, puts the crossover at roughly quality
80–85: below it 4:2:0 needs ~2–4% fewer bits for equal rated quality, above
it 4:4:4 needs ~4.5% (q85) to ~11% (q90) fewer.

**Conflicting metric evidence.** On four real 24 MP Lightroom exports,
SSIMULACRA2 slightly *favors* 4:2:0: ~2.6% fewer bits at equal score
(SSIMULACRA2 83–88). We keep the human-study rule: human ratings are the
stronger evidence for chroma artifacts, the metric difference is small, and
the failure mode of 4:2:0 (color bleeding on fine saturated edges) is what
photographers notice. Users who prefer smaller files choose 4:2:0 or the
Smaller files preset (Q78, where automatic chroma gives 4:2:0). Content-adaptive rules were not adopted: no published,
validated rule exists for JPEG.

## 5. Encoder effort and presets

`Effort` maps to zenjpeg presets: fast = `ZenProgressive` (AQ, no trellis),
balanced = `HybridProgressive` (AQ + trellis; zenjpeg's own default).
Above zenjpeg's raw-DCT cap of 128 MiB (≈22 MP at 4:4:4, ≈44 MP at 4:2:0)
balanced falls back to zenjpeg's older trellis, which ignores the AQ
strengths, so there AQ has no effect (see `docs/upstream.md`). On
real 24 MP exports balanced needs ~2–3% fewer bits than fast at equal
SSIMULACRA2, at ~3× (WASM) to ~4.6× (native) the encode time; it stays the
default because compression efficiency outranks speed for this tool.

**No "max" effort.** zenjpeg's `HybridMaxCompression` produced
*byte-identical* output to `HybridProgressive` on 24 MP 4:4:4 photos: its
rate-distortion stage keeps the raw DCT only below a fixed 128 MiB
(`MAX_RDO_RAW_DCT_BYTES`), and 24 MP at 4:4:4 needs 144 MB (≈137 MiB), so
both fall back to the same single-pass trellis. A control without effect in the main
use case was removed rather than shipped. Revisit if zenjpeg lifts or
exposes the cap. zenjpeg's trellis module has no SIMD paths at all
(native or WASM), which is the main speed headroom upstream.

## 6. Metadata: own TIFF-IFD reader and Exif writer

**Decision.** Parse TIFF structures and write the JPEG's Exif/XMP/ICC/IPTC
segments with focused, bounded, fuzzed code in `metadata/`, validated in
tests by kamadak-exif and ExifTool.

**Why.** Existing crates either copy the whole TIFF including pixel strips
into memory (little_exif), require the entire file and have an experimental
writer (kamadak-exif), lack a general edit API (zenmeta), or are C++
(xmp_toolkit; no WASM). We need precise control: copy photographic tags,
rebuild storage tags, rewrite dimensions/orientation, remove GPS from every
container, and never emit Extended XMP. Details: docs/metadata.md.

## 7. Orientation is applied to pixels

The output is stored upright with orientation 1 (lossless pixel
reordering), so it displays correctly in every viewer, including those that
ignore EXIF orientation. Metadata dimensions/orientation are rewritten to
match.

## 8. WASM interface: raw C ABI, one instance per Web Worker

No wasm-bindgen: the worker needs one call (convert bytes with settings),
so a ~100-line C ABI with JSON in/out avoids a JS glue generator and its
version coupling. Each worker owns an instance; a trap (panic, OOM) kills
only that instance, which the worker re-creates. No wasm threads (they need
cross-origin isolation headers that GitHub Pages cannot set); parallelism
comes from a bounded pool of workers, one file each.

## 9. Frontend: Vite + TypeScript, no UI framework

One screen with a settings panel and a job list does not need a component
framework. Hand-rolled DOM keeps the bundle tiny and the code direct. Vite
provides the dev server, worker bundling, content hashing of the WASM file
and relative `base: './'` paths for subpath hosting.

## 10. File safety

Sources are only ever read. Outputs are written to a hidden partial file
(`.<name>.jpg.<token>-<n>.pixelpareto-partial`; CLI and web add a
per-writer token so concurrent runs never share or delete each other's
partials, and cleanup deletes only stale names of exactly that shape) and published
when complete: CLI via hard link, which fails instead of clobbering a file
that appeared meanwhile, or, on file systems without hard links, by
exclusively reserving the name and renaming over the reservation; browser
via `FileSystemHandle.move()`. Partials are cleaned up only by the writer
that created them, or at the next run when older than 15 minutes. The CLI's
`--report` file is published the same way and refuses existing paths (a
review found it could truncate a hard-linked source).

In the browser, only one batch runs per browser profile (Web Locks), a 0-byte
JPEG left by an interrupted direct write is replanned as "empty leftover,
will be replaced" (the CLI applies the same rule), and directory names
occupy output names. **Residual race:** the File System Access API has no
exclusive create or "rename only if absent", so between the final absence
check and `move()` (or the direct write) there is a window of a few
milliseconds in which a file of the same name created by *another program*
(the CLI, a sync client) could be replaced. Tabs of this app cannot cause it.
The native CLI has no such window (hard-link publish). Details:
web/README.md, "File safety".
Names are planned deterministically from the directory listing
(docs/pipeline.md, "Naming"), so an interrupted batch re-plans to the same
names and, with the default "skip existing" policy, resumes.

## 11. Comparison view

One photo, original vs. JPEG at the settings being tried, before a batch
(`preview.rs`, `web/src/ui/compare-*.ts`, `web/src/worker/compare*.ts`).

- **The real pipeline, split.** `pipeline::prepare` (decode, upright,
  color) and `pipeline::finish` (encode, metadata, measure) are what
  `convert` runs; the comparison keeps the prepared image and calls
  `finish` per settings change. Size and metrics are therefore those of the
  file a batch writes with the same settings (the JPEG bytes are tested to
  match). A change of color handling re-reads the photo instead of keeping a second
  copy of the pixels.
- **Measuring is a separate step, in a separate worker.** SSIMULACRA2 in
  WASM costs several times the encode (decision 16), and a WASM
  call blocks its worker. The size and pixels appear when the encode
  finishes. The JPEG then goes to a second, short-lived worker that opens
  the photo itself and measures it, so panning, zooming and switching views
  keep drawing meanwhile (they wait only for a running encode). That
  worker is terminated afterwards, which frees its memory. The price: each
  measurement reads and decodes the photo again first (a second or two for
  a large TIFF), and while it runs a second copy of the photo is in memory.
- **Cancellation.** A WASM call cannot be interrupted without shared
  memory (needs cross-origin isolation, see 8). Changes are debounced; the
  worker drops queued requests that newer ones replace; outdated results
  are not measured (an outdated encode that finishes is shown, labelled,
  because the worker's pixels now are that JPEG). A plain encode already
  running finishes. A running measurement is abandoned by terminating its
  worker. A running target search (encodes and measurements in the view
  worker) is abandoned by terminating the view worker and opening the photo
  in a new one, which is much faster than waiting.
- **Bounded memory.** The page never holds the full-resolution image: the
  worker renders a whole-image overview (fit size, ≤ 2560 px) and 1:1 crops
  of the visible area plus a margin (≤ 16 MP), as sRGB RGBA: overviews of
  all three views and crops of the original and the JPEG stay drawn even
  when hidden, so flipping between them has no gap (this raises the page's
  canvas memory to at most about 250 MB in difference view at 100%). The
  comparison
  has its own worker (one prepared image plus one 8-bit decode), plus the
  measuring worker while a measurement runs, and is only available while
  no batch runs. It keeps the pixels during encoding, which
  a batch without measurement releases, so its peak is somewhat above a
  batch worker's: a photo at the edge of the memory limit can convert in a
  batch but fail in the comparison. Closing it
  terminates the worker, the only way to give WASM memory back.
- **Color.** The canvas assumes sRGB. A source kept in a wide-gamut space
  is converted for display with the same `SrgbConverter` as "Convert to
  sRGB", and the decoded JPEG with the same profile, so both sides are
  managed alike. Downscaled views average in linear light. 100% means one
  image pixel per device pixel.
- **Nothing is written.** The view only calls `getFile`. "Apply to batch"
  copies quality, target, chroma, progressive, effort and color into the
  settings panel; metadata settings always come from the panel.

## 12. ZIP TIFFs: own strip decoder in front of the `tiff` crate

**Decision.** Striped Deflate ("ZIP") TIFFs with 8/16-bit unsigned samples,
predictor none or horizontal, BlackIsZero or RGB, at most one extra
sample and consistent strip tables (what Lightroom writes) are decoded by
`decode/strips.rs`. It inflates each strip with fdeflate in one call
straight into its place in the final sample buffer, then fixes byte order
and undoes the predictor in one pass while the strip is in cache.
Everything else (tiles, LZW, PackBits, WhiteIsZero, odd tables) still goes
through the `tiff` crate, and so does the whole image if any strip does
not inflate cleanly: damaged and unusual streams keep the old behavior
and messages, at the cost of decoding twice.

**Why.** The `tiff` crate inflates through flate2's streaming reader
(miniz_oxide with a 32 KB ring window, copied out) and undoes the
predictor byte-wise in a second pass (~150 ms per 24 MP 16-bit image,
against ~35 ms for a plain `u16` loop). Inflate itself is the floor: on
literal-heavy 16-bit photo data, fdeflate, zlib-rs and miniz_oxide all
need 0.7–0.95 s per 24 MP natively; in WASM fdeflate and zlib-rs ~1 s,
miniz_oxide 1.25–3 s (benchmarks.md, "TIFF
decode"). fdeflate was among the fastest in both and is already in the
build (via `png`), so the change adds no crate. Output is bit-identical,
checked sample by sample against libtiff-written files and against the
`tiff` crate.

**Not done.** Decoding strips on several threads: the CLI (`--jobs`) and
the web app (one worker per photo) already use every core across photos,
so it would not raise batch throughput, and WASM has no threads
(decision 8). LZW is not on the fast path: expanding the codes dominates
there and the path measured no gain in WASM; Lightroom does not offer LZW
at 16 bit.

## 13. Worker memory budget: admission per file, a fresh worker per file

**Decision.** The web app does not size its worker pool up front. Shortly
before a file is dispatched, its header is read for the pixel count
(`web/src/batch/dimensions.ts`: classic TIFF and PNG; a few files ahead),
and `web/src/batch/memory.ts` estimates the peak WASM memory of converting
it (more with measurement or target search, which keep the pixels). The pool
(`web/src/batch/pool.ts`) starts the file only while the estimates of all
running files fit max(1 GiB, half of `navigator.deviceMemory`) (8 GB
assumed when the browser does not say; Chrome reports at most 8, so the
budget is at most 4 GiB). The worker count is only the upper bound: cores
− 1, at most 6, in auto mode, or the user's choice.

- **A fresh worker per file.** WASM memory never shrinks, and terminating
  the worker is the only way to give it back. Every file runs on a new
  worker (the module is compiled once on the main thread), which is
  terminated afterwards. Nothing is held between files, so the estimate of
  a file is all the accounting there is.
- **No deadlock, no starvation.** A file that does not fit stays at the
  head of the queue; smaller files do not overtake it. Once nothing else
  runs, it starts alone, even if it exceeds the budget on its own.
- **Unknown dimensions.** A file whose header is unreadable (also BigTIFF)
  runs alone: its estimate is infinite. The size used is the file's size at
  that read, not at the scan. Header reads have no timeout, like the
  conversion's own read of the same file: if storage stops responding,
  Cancel ends the batch.

**Why.** Before, the pool was sized once for the largest of the 16 largest
files *by byte size*. A highly compressible 100 MP panorama of 6 MB among
sixteen 144 MB 24 MP TIFFs was never sampled, so the pool ran 6 workers
where a pool sized for the panorama would have had 3. But sizing for the
largest image would have slowed every other file of a mixed batch to that
pool size. Admission per file is both safe and faster: the 24 MP photos
run at the full worker count, and only while the panorama runs do fewer
files run alongside it, when memory requires (`web/test/unit/admission.test.ts`,
"mixed batch": 10 workers, 4 GiB, the panorama with 8 others).

**Why not reuse workers.** A reused instance keeps its largest file's
memory and fragments: converting alternating 144 MB and 115 MB 24 MP TIFFs
grows it 322 → 322 → 459 MiB, and after a 100 MP panorama it stays at
1250 MiB for every later file. Reuse therefore needs high-water tracking,
recycling and eviction heuristics, and estimates that cover the fragmented
state. Starting a worker costs ~6 ms in Chromium; with the memory setup a
fresh instance pays again, a 24 MP conversion took 0–6 % longer one at a
time, and a batch of 12 real 24 MP exports on 4 workers took the same time
(16.3 s) either way. Only very small images (< 1 MP) are ~10–15 % slower.

**Calibration** (`scripts/measure-wasm-memory.mjs`, fresh instance per
file, Node/V8; synthetic fixtures from `pixelpareto gen-fixture` plus flat,
highly compressible TIFFs; default settings, target SSIMULACRA2 85):

| Input (16-bit RGB unless noted) | Plain | Measure | Target | Estimate plain / measured |
|---|---:|---:|---:|---:|
| 6 MP, ZIP 29 MB | 110 MiB | 255 MiB | 267 MiB | 122 / 282 MiB |
| 24 MP, flat, ZIP 0.4 MB | 296 MiB | 626 MiB | — | 346 / 746 MiB |
| 24 MP, 8-bit, raw 72 MB | 230 MiB | — | — | 346 MiB |
| 24 MP, raw 144 MB (also 12 real exports: 314–322 MiB) | 322 MiB | 656 MiB | 697 MiB | 346 / 746 MiB |
| 50 MP, ZIP 238 MB | 610 MiB | — | — | 668 MiB |
| 100 MP, flat, ZIP 6 MB / ZIP 471 MB | 1208 / 1214 MiB | 1737 MiB | — | 1288 / 2703 MiB |

Model: plain 48 MiB + 13 B/px; measurement or target search 128 MiB + 27
B/px (one estimate for both: they differ by ~6 %, and the number of photos
that fit is the same). With the default 4 GiB budget the 6-worker cap is reached
by plain 24 MP conversions (11 would fit), 5 run with measurement or a
target. A 100 MP panorama fits next to 8 plain 24 MP photos, so the cap,
not memory, limits such a batch; budgets of 2 GiB (4 GB devices) or
larger panoramas throttle. Progressive mode,
effort, quality 99 and conversion to sRGB left the 24 MP peak at 322 MiB;
forced 4:2:0 lowers it to 289 MiB.

For ordinary exports the input size barely matters: the input buffer is
released after decoding and its space reused (0.4 MB vs 144 MB file: 296
vs 322 MiB). A file much larger than its pixels (layered or multi-page
TIFF; the decoder reads only IFD0) or with an alpha channel is different:
while decoding, the whole file and the decoded 16-bit samples are in
memory, RGB (6 B/px) or RGBA (8 B/px) plus its alpha-flattened RGB copy
(6 B/px). The estimate is therefore at least BASE + file size + 6 B/px, or
14 B/px with alpha (the header reader reports TIFF SamplesPerPixel 2 or ≥ 4
and PNG color types 4 and 6 as alpha).

## 14. Benchmark method: per-image BD-rate, every encoder as a process

`pixelpareto bench --suite pareto` (docs/benchmarks.md, "Method") compares
encoders per image and aggregates afterwards. Averaging scores and sizes
over images first, as the first version did, lets large or easy images
dominate and hides images where an encoder loses; per-image Bjøntegaard
rates give a distribution (median, percentiles, bootstrap CIs, share won,
worst case). Choices:

- **Piecewise-linear log-rate interpolation**, not the classic cubic fit:
  with 12 points per curve the error is small, it cannot overshoot, and it
  matches the earlier trellis comparison.
- **Rate–quality frontier** before interpolating: a point that costs more
  bits but scores lower is dropped, so log-rate is a function of the score.
- **External tools from `PATH`**, skipped with a note when missing: no
  encoder is vendored or linked, licenses stay separate, and CI needs none
  of them (the math is unit-tested).
- **zenjpeg runs as a process too** (`pixelpareto bench-encode`), reading a
  PPM like the external encoders, so wall time and peak memory
  (`/usr/bin/time`) are measured the same way for all.
- **jpegli gets 16-bit input** (16-bit PPM), MozJPEG and libjpeg-turbo the
  8-bit rounding (they cannot take more); all are scored against the same
  16-bit reference.

## 15. Replace is remembered, and confirmed when it comes from an earlier visit

The existing-JPEG policy is saved like every other preference, Replace
included: a photographer who re-exports regularly wants it to stick. To
keep a forgotten setting from overwriting JPEGs in another folder, a Replace
restored from storage is confirmed in a dialog before the first batch of the
visit that would overwrite files in place; its confirm button unlocks after
1.5 s so a habitual double click or Enter cannot accept it. Choosing Replace
in the panel, or confirming once, counts for the rest of the visit (the
start button keeps saying "Replace N JPEGs and start" on every plan).
Download mode overwrites nothing on disk and never asks.

## 16. Two WASM builds: relaxed SIMD where the browser has it

`scripts/build-wasm.sh` builds the module twice from the same code:
`pixelpareto.wasm` (SIMD128) and `pixelpareto-relaxed.wasm` (SIMD128 plus
relaxed SIMD). The page loads the relaxed build when `WebAssembly.validate`
accepts a relaxed instruction (`web/src/capabilities.ts`: Chrome/Edge 114+,
Firefox 146+), and the plain build otherwise (Safari as of 2026) or when the
relaxed one fails to load. The service worker precaches both (+2.8 MB,
although a browser uses one): simpler than a per-browser precache list, and
a browser update that adds relaxed SIMD still works offline.

**Why.** fast-ssim2 computes SSIMULACRA2 with fused multiply-add (one
rounding), like the libjxl reference, through magetypes' `mul_add_portable`.
SIMD128 has no FMA instruction, so magetypes emulates it exactly in software
(f64 arithmetic with round-to-odd, about 25 instructions per two lanes).
That emulation was ~80 % of the measurement time: measuring a 24 MP photo
took 18–19 s in V8 against 1.8 s natively (46–54 s under heavy load). In
a relaxed-SIMD build magetypes probes once whether the engine's
`f32x4.relaxed_madd` rounds once (it does on arm64 and on x86-64 with FMA3)
and then uses that single instruction; an engine that rounds twice keeps the
exact software path.

**Rejected.**
- Plain multiply-then-add (a patched fast-ssim2 or magetypes): about as
  fast, but SSIMULACRA2 dropped by 0.09–0.93 points on all 8 test images.
  The recursive Gaussian has poles on the unit circle and accumulates the
  extra rounding error, which the metric reads as distortion. Browser scores
  and target-quality choices would no longer match the command line.
- A relaxed-only build: Safari cannot load it.
- A faster exact software FMA: needs a fork and would recover only ~2×.

**Verified (2026-12-15)** in V8 on arm64 against the native arm64 command
line, 8 images (two Kodak, three CLIC, synthetic 16-bit sRGB and P3, 8-bit
gray): the relaxed build's SSIMULACRA2, PSNR and JPEG bytes are identical.
The plain build matches for 8-bit inputs but is 0.005–0.05 points off for
16-bit ones and wrote different JPEG bytes for the gray image: its
non-portable `mul_add` (zenjpeg, parts of fast-ssim2) stays unfused, while
the relaxed build fuses it as native code does. Consequence: WASM output is
no longer the same on every machine; it depends on the browser (Safari or
not) and on whether the CPU fuses (an x86 CPU without FMA3 rounds twice and
gets Safari's measurement speed). Relaxed min/max differ from strict ones
only for NaN and ±0, which pixel data does not produce. Timings:
docs/benchmarks.md ("Quality measurement in WASM").

## 17. Three UI levels over one settings model

The settings sidebar has three levels, Simple, Photographer and Expert
(docs/ux.md). They are views over the one `Settings` model that the worker
receives; nothing about encoding is stored per level, and the level itself
is a UI preference (`prefs.level`). Alternatives were separate settings per
level (two sources of truth, and an output that would change on a mere view
switch) and a wizard (configures once, hides what is active afterwards).

- **Switching never changes settings.** A level that cannot express the
  current settings says "Custom (Q88 · 4:4:4 · Fast)" instead of snapping
  them to the nearest choice. Only an explicit choice (preset, slider stop,
  speed, photo-information preset, Reset) writes settings. The settings
  survive any round trip through the levels unchanged (an e2e test).
- **Choices are detected by effective values.** Chroma `auto` is resolved
  before comparing, so Q87 auto and Q87 4:4:4 are the same choice. Target
  mode never matches a preset or stop.
- **Presets come from the benchmark** (12 real 24 MP exports; median
  SSIMULACRA2 / typical size): Smaller files Q78 4:2:0 76.6 / 2.4 MB,
  Balanced Q87 4:4:4 82.3 / 3.8 MB, Extra detail Q95 4:4:4 87.4 / 6.8 MB,
  all balanced effort and standard progressive. At equal score 4:2:0 is
  4–5 % smaller below SSIMULACRA2 ≈ 79 and within noise from 79 to 82
  (Q84 4:2:0 → Q85 4:4:4: +2.7 for +24 % bytes), so only the small preset
  uses it. Every preset (and every detail stop)
  stores chroma `auto`, whose rule (4:4:4 from Q85) gives exactly these
  subsamplings, so a user who lowers the quality later still gets the
  automatic choice. They live in one table (`presets.ts`) with a one-line
  purpose; Balanced's values are the defaults in model.ts. Balanced is the
  default everywhere: `Settings::default()` in
  the core (and so the CLI) is Q87 with `auto` too, the old default changes
  only in quality (90 → 87). testdata/default-settings.json is the shared
  vector that both the Rust and the web tests compare against.
- **Photographer's scale: seven equal stops, Balanced in the middle.**
  Minimum Q70, Smaller files Q78, Q82, Balanced Q87, Q90, Extra detail
  Q95, Maximum Q98, all chroma `auto`. Only the three presets are
  labelled, with Simple's names, so the levels speak one language; the
  track has ticks but no fill, which read like a progress bar. The cost of
  moving right is shown, not described: every stop has a typical size per
  24 MP photo and the hint compares it with Balanced ("78 % larger than
  Balanced"); Simple shows the same comparison. All sizes come from one
  table of stops (`DETAIL_STOPS`), the percentages are derived from it,
  and both are hidden unless effort and progressive mode are the ones
  measured. Quality numbers and chroma stay in the tooltip and value text.
- **Speed is effort only.** Balanced vs. fast at equal score saves just
  1–3 % at 24 MP 4:4:4 (zenjpeg's legacy trellis above its size cap; 4–6 %
  on small images); Fast Q87 scores like balanced Q85 at +2.6 % bytes and
  is ~2.5× faster in WASM. Balanced stays the default (it is what sets the
  app apart from jpegli), Fast is offered in Photographer. Progressive scan
  search saved < 0.6 % for ~2.5× the encode time, so it is Expert-only;
  Photographer shows it as a Custom speed.
- **Storage moves to version 2** (same key) and keeps settings exactly: an
  update must not change the bytes a user's next batch writes. Version-1
  users whose settings are a new preset, or exactly the old defaults (Q90
  auto, which most users never changed), with color preserved, default
  metadata, measurement off and no target open in Simple (the old defaults
  as a Custom entry next to the presets); everyone else in Expert, where
  their choices are visible. Fields missing from a version-1 document take
  the defaults of that time (Q90 auto), not today's. A document from a
  newer version is read field by field (best effort) instead of being
  discarded. Reset restores settings and preferences but keeps the level,
  which is a view choice.
- **Creator and copyright are a switch of their own** (`copyright`,
  docs/metadata.md), across EXIF, XMP and IPTC: kept even when those
  container switches are off, removed from all of them when off. Many
  photographers keep exposure and camera data private but want their
  copyright in every delivered file; with copyright tied to the container
  switches that needed EXIF on (and so all capture data). The photo
  information presets: Photography = the defaults (copyright on), Personal
  library = Photography + serial numbers (a personal archive
  wants to know which body took a photo) + people (see below), Minimal = ICC + copyright only.
  GPS location is its own switch and the only way to turn it on: Photography
  and Minimal turn it off, Personal library leaves it as it is, so choosing a
  preset can never add a location to delivered files.
  (changed for the public beta: presets never turn GPS on)
  The core's serde default for the field is on, so settings JSON without
  it still parses; unknown fields stay rejected. Version-1 documents,
  which had no such switch, get `copyright = exif || xmp || iptc`: creator
  and copyright stay wherever a container kept them, and only users who
  turned all three off lose nothing they had (they had none). Besides
  `people` (below), this is the one settings change the migration makes;
  it can add creator and
  copyright to a container that was off (e.g. an XMP packet with only
  `dc:rights` when XMP was off), including creator contact information
  (IPTC 2:118 Contact, `Iptc4xmpCore:CreatorContactInfo`), which is the
  point of the switch.
- **People are a switch of their own** (`people`, docs/metadata.md): names
  of people and face or other image regions in XMP. Off by default and in
  Minimal, on in Personal library: delivered and shared JPEGs
  should not name the people in them unless asked; a personal archive
  wants its face tags. The core's serde default is off, so settings JSON
  without it (older CLI files, the stored web document) drops people, the
  privacy-preserving direction. The one exception is the web migration of
  a stored document without the field that is otherwise Personal library:
  it gets `people = true`, so that choice keeps meaning what it did and is
  not shown as Custom. Removing whole region structures (also pets or
  focus areas) is simpler than sorting regions by type, and they are
  rarely useful in a delivery JPEG. People's names in keywords stay: they
  cannot reliably be told apart from other keywords.
- **Hidden but active**: Simple and Photographer do not show fidelity
  measurement ("Measure fidelity", the UI's name for the SSIMULACRA2 and
  PSNR measurement; the fields keep their names) or target mode, so when
  either is on they say so in one line with a
  "Turn off" button. Simple does not show color either: its output line
  says "converted to sRGB" when that is on, and such users migrate to
  Expert. Results are shown by level too: Simple and
  Photographer report size per photo and time instead of the source-vs-JPEG
  percentage, and the file table hides columns with a level attribute (CSS)
  rather than being rebuilt.

## 18. Balanced stays Q87 4:4:4 at Optimized speed

Re-checked with a quality × chroma × speed sweep on 12 real 24 MP exports
(docs/benchmarks.md, "Size & detail scale"). Around Balanced's fidelity
(SSIMULACRA2 ≈ 82) every candidate is within ≈2 % in size: balanced 4:2:0
at Q≈89 is 1.2 % smaller; fast needs Q≈88 to match and is 1.5 % larger.
The 4:2:0 figure rests on 8 of the 12 photos: sizes at equal score are
interpolated per photo along each sweep, the 4:2:0 sweep ends at Q90, and
on 4 photos even Q90 4:2:0 scores below 82, so they cannot be compared
there. The 4:4:4 sweep (up to Q98) reaches 82 on all 12. That is about
which photos can be compared, not a score every photo reaches at Balanced:
Q87 4:4:4 itself scores a median of 82.3 (P10 80.5), and it is a measured
point on every photo. A 1.2 % gain on two thirds of the set does not
justify a different default, so Q87 4:4:4 stays. Fast would encode ~4×
faster natively, but making it the Simple default would mean a different
quality number per level for the same "Balanced", and file size ranks
above speed here; revisit when zenjpeg's faster trellis (the fork's SIMD
work) is available, which narrows the gap. The smaller stops stay 4:2:0
(4–5 % smaller than 4:4:4 below SSIMULACRA2 ≈ 79).

## 19. Find your sweet spot: blind A/B over the size & detail stops

"The smallest JPEG you'd be happy to keep." A dialog opened under the
quality choice at every level (and from an invitation when a folder is
opened) asks two blind questions on one of the user's own
photos instead of explaining quality numbers (docs/ux.md).

- **A staircase, not a full ranking.** Round 1: Q82 against Balanced
  (Q87), the step from 4:2:0 to 4:4:4 (+44 % in size).
  Preferring Balanced goes up (round 2: Balanced against Extra detail,
  Q95); no visible difference, or preferring Q82, goes down (Smaller files,
  Q78, against Q82). Round 2 keeps the larger stop only if it was
  preferred. "No visible difference" always counts for the smaller stop:
  the question is the smallest acceptable file, not the best one. Two
  rounds reach four of the seven stops (Q78, Q82, Q87, Q95); Minimum and
  Maximum stay a slider choice. More rounds, or repeating a pair to check
  consistency, would make it a test the user has to sit through.
- **Q82 4:4:4 is not a stop.** It scores 80.6 at 3.13 MB (−18 % against
  Balanced), between Q82 4:2:0 and Balanced. But at equal SSIMULACRA2
  (≈80–82) 4:2:0 and 4:4:4 are within noise (docs/benchmarks.md, "Size &
  detail scale"), so it is a point on the same size/score curve as the
  automatic chroma, not a better one; Expert can set it.
- **Blind.** Which stop is A is random per round (`Math.random`, injected
  in tests); nothing about the stops, not even sizes, shows until the
  reveal. The pair is always encoded smaller stop first, so the progress
  bar's timing does not hint at which side is which. The reveal then
  shows the recommendation with its size against Balanced on the tested
  photos and its typical size from `DETAIL_STOPS` (only where `typicalMb`
  has one: balanced effort, standard progressive), and, folded, which
  side was which on this photo, its JPEG sizes and the answers.
- **The preview is the output.** Each candidate is the panel's settings
  with `applyStop` (quality, chroma auto, target off) and measurement off:
  exactly what a batch writes after "Use my sweet spot", which applies
  the same stop the same way. Speed, progressive mode, color and metadata
  are the user's. (The first version always encoded at balanced effort
  and standard progressive, where the typical sizes were measured; a
  Fast user then compared JPEGs they would never get.) No SSIMULACRA2:
  the point is the photographer's own judgement.
- **Both seen, at the usual size.** The answers unlock only after B has
  been shown once per round (A shows first; the status line says so and
  follows each flip, announcing the unlock), and every round starts at
  Fit with the advice to view at the usual size and zoom in only when
  unsure: the question is what the photographer would notice, not what
  pixel peeping at 200 % finds.
- **"Your sweet spot" is remembered** as one preference, the stop's
  quality (`prefs.sweetSpot` in the same storage document, version 2:
  absent in older documents means none, values that are not a stop are
  ignored). Simple offers it as a fourth choice, or tags the preset it
  equals; Photographer and Expert mark it on their scale of stops. In
  Simple it behaves like a preset: choosing it applies the stop at
  Optimized speed (balanced
  effort, standard progressive), and only settings on that stop at that
  speed show as it rather than Custom, since the presets match only at
  their speed too. "Use my sweet spot" in the dialog applies just the
  stop, keeping the speed that was compared. A new comparison overwrites
  it and "Reset to defaults" forgets it, like the other preferences;
  there is no separate forget.
- **Calibration over several photos.** One photo is a judgement on that
  photo; what a folder needs depends on its hardest photos (faces,
  foliage, night skies). So after each photo the dialog offers the next
  one, up to five, picked as a spread over the plan's order (evenly
  spaced slots, the one whose nearest used photo is farthest away first:
  deterministic and unit-tested, no randomness the user could not
  reproduce). Each photo runs the same two rounds; nothing is pooled
  across photos but the results. The recommendation is the largest
  result up to four photos, so it is enough on every tested photo. Only
  at five photos is one exception allowed (the second largest): a single
  photo that asks for more is as likely an outlier, or an unsure answer,
  as a property of the folder, and taking the maximum of five would let
  one answer decide alone and make more photos only ever push the size
  up. With fewer photos one exception would be too large a share (one of
  four). The reveal says on how many photos it is enough and what the
  exception preferred, so the photographer can still choose the larger
  stop. Savings on the tested photos use the JPEGs the rounds encoded
  (Q82 and Balanced always, plus Q78 or Q95); a stop the staircase did
  not encode for a photo (Q95 for one that went down, Q78 for one that
  went up) is estimated from that photo's Balanced size by the ratio of
  the typical sizes in `DETAIL_STOPS`: encoding it only for the reveal
  would cost a third encode per photo for one line of text. Those sizes
  were measured at Optimized speed; the ratio is used at any speed, an
  approximation that only affects estimated stops. The estimate for the
  folder (mean per tested photo times the photos the batch will write,
  skipped ones not counted) is labelled as one and shown only when there
  are more of those than were tested. "Redo this photo" drops just that
  photo's result; a fresh calibration is closing and reopening the
  dialog, so one button cannot discard several photos' answers. Stored:
  only `prefs.sweetSpotPhotos` (1–5) next to `prefs.sweetSpot`, for
  Simple's "Based on your visual preference on 4 photos."; a sweet spot
  stored before it counts as one photo.
- **The comparison's viewer, two decodes.** The stage (pan, zoom, crops,
  renders in the comparison worker) is shared with the comparison view
  (`compare-stage.ts`). To flip without re-encoding the worker keeps two
  8-bit decodes: `pp_preview_keep` moves the last encode's decode into a
  second slot (render layer `kept`), and the next encode fills the usual
  one. A move, so there is never a third copy; the smallest ABI change
  that does it (an encode into a chosen slot would need a slot argument on
  every encode and render). The cost is one more 8-bit decode of the photo
  while the dialog is open: 3 B/px, 69 MiB at 24 MP RGB. Measured on a
  24 MP 16-bit TIFF (Node/V8, peak WASM memory over open and three
  encodes): 432 MiB without a kept decode, 468 MiB with one. The peak
  rises by 36 MiB, not 69, because repeated encodes fragment the heap:
  without keep it already grows by about one decode between the first and
  second encode (363 → 432 MiB) and holds that space free during the
  next encode; the kept decode fills part of it. Like the comparison it
  runs only while no batch runs, and it starts no measuring worker, so its
  peak stays below the comparison's while that measures (a second
  prepared copy).

## 20. Linear and HDR output profiles: keep, warn, never tone-map

darktable (and others) can export with a linear profile (linear Rec.709,
Rec.2020, ProPhoto) or an HDR one (PQ or HLG Rec.2020/P3). Both are valid
profiles, so the image decodes and, by the usual rule, the JPEG keeps its
code values and the profile. That is wrong in practice: 8-bit linear code
values leave a handful of levels for the shadows (banding), and an SDR
viewer shows PQ/HLG with wrong brightness and contrast.

**Decision.** Detect these curves (`color::unsuited_curve`): for RGB
profiles by the `cicp` tag when it states a transfer (8 linear, 16 PQ,
18 HLG; any other stated transfer is SDR, whatever the fallback curves
say), else by the
effective gamma of each tone curve at mid code,
`ln(Y(0.5)) / ln(0.5)`: below 1.3 linear, above 3.0 HDR. SDR curves lie
between (ProPhoto 1.8, Rec.709 1.9, sRGB 2.2, L* 2.4, DCI 2.6); HLG gives
3.6 and PQ 6.8, so the thresholds have wide margins. LUT-based profiles
are not judged. The report then warns and names the fix (an sRGB or other
gamma-encoded/SDR output profile in the editor).

- **Linear, 16-bit source:** Convert to sRGB fixes it, so no warning is
  given then. A matrix/TRC profile with a gamma-1.0 curve converts exactly
  (the f64 path of #3); one whose `cicp` tag says linear goes through
  moxcms, like every `cicp`-tagged profile. With Preserve the warning also
  suggests Convert to sRGB. Preserve is not overridden silently: a
  wide-gamut linear source would lose gamut in sRGB, and the setting must
  keep meaning what it says.
- **Linear, 8-bit source** (darktable's TIFF default is 8 bit): the
  source is banded already, so the warning is given with either setting
  and never suggests the conversion. It suggests a gamma-encoded output
  profile, and under Convert to sRGB also a 16-bit export (a 16-bit linear
  export only helps when converted).
- **PQ/HLG:** always a warning. Conversion maps the curve colorimetrically
  without tone mapping (a too dark result; the warning says so), and
  choosing a tone mapping is the editor's job, not ours.
- Not done: re-encoding linear data to a gamma-encoded variant of the same
  primaries (needs a profile per space; the editor export is the better fix).

Tests: `color::tests::linear_and_hdr_tone_curves_are_recognized` (sampled
PQ/HLG curves, `cicp` tags, gray, every standard profile stays clean),
`decode_edge_cases.rs::linear_profile_is_kept_with_a_warning_unless_converted`.

## 21. Editor-neutral export guidance, one preset

PixelPareto is the final JPEG stage for any editor that exports 16-bit
integer TIFF; the landing page names no single editor. The guides cover
Lightroom Classic, Lightroom, Capture One, darktable and "Other"
(docs/ux.md, Export guides). Only Lightroom Classic gets a preset file:
Lightroom (cloud) had no user-defined export presets as of 8.3.1 (forum;
the guide words this conditionally), Capture One recipes have no import/export
and an unknown format, and darktable's `.dtpreset` holds a version-specific
binary blob we cannot generate or check without darktable. A wrong preset
is worse than six written steps. Every claim in the guides is recorded with
its source and date in docs/editors.md; claims we could only find in
forums are worded generically or left out. The chosen editor is a stored
UI preference (`prefs.editor`), defaulting to Lightroom Classic so the
landing page always shows a concrete choice.

## 22. Web first, native later

A paid native macOS app around the same engine is possible later: a Tauri 2
shell that reuses this TypeScript/HTML/CSS frontend and links
`pixelpareto-core` natively (docs/architecture.md, "Future desktop app").
It would earn its place by what a browser cannot do well (native speed and
threads, file access without permission prompts, watching folders), not by
taking anything away from the web app.

- **Now:** no monetization, ads, accounts, native code or restrictions in
  the web app, and no feature held back for a native version. The web app
  stays complete and free (AGPL).
- **Keep the way open:** the core stays platform-independent (no I/O but
  byte slices, no threads, no browser or OS APIs); settings stay a
  portable JSON document (the settings contract, `prefs` only for UI);
  interfaces between the UI and the engine pass settings, file references,
  slots and bounded data, never full-resolution pixels or whole files where
  a reference would do.
- **No premature abstractions:** no "backend" interface, plugin layer or
  second build target until the native app exists. The seams named in
  docs/architecture.md are where it would plug in; they change then, with
  a real second implementation to shape them.

## 23. Things deliberately not done

From a literature review (2026-12): learned pre-filters and denoising
(change the photograph), arithmetic coding and 12-bit JPEG (not decodable by
browsers/common viewers), XYB JPEG (needs ICC-aware decoders), Guetzli-style
per-image table search (slow, metric-optimized), decoder-side deblocking (we
don't control viewers), zenjpeg's experimental `boundary-rd` (gains are at
low quality). Sharp-YUV downsampling for 4:2:0 may be revisited with an A/B
benchmark.

## 24. Public beta: privacy-safe presets, outreach without network

- **Only the GPS switch turns GPS on.** Photo-information presets may turn
  GPS off (Photography, Minimal) but never on; Personal library leaves it as
  it is. A preset click must not undo a privacy choice. Simple names any
  photo information beyond the default, so the simplest level never hides
  that serial numbers or names of people are written.
- **Feedback and diagnostics never leave the app by themselves.** Feedback
  is a link to a GitHub issue form, prefilled with app version, level and
  browser family only, and labelled as a public issue that needs an account.
  "Copy diagnostics" builds an allowlisted plain-text report (versions,
  capabilities, settings, counts, error codes, timings), shows it read-only
  and copies it only on request. Allowlist over redaction: error messages
  and report fields can contain file names and metadata.
- **Site links only when a site exists.** The build-time `PP_SITE_URL` is
  empty by default (GitHub Pages builds); then the app shows no links to the
  product website and no desktop note.
- **Desktop preview after a clean batch, on macOS only**, worded as
  exploration ("exploring", "planned one-time purchase"), dismissible for
  good, never on errors, cleanup problems or mid-batch. It measures interest
  in a native app without interrupting the work or implying it exists.
- **Phones and tablets** get an explanation and a link to the website's blind
  comparison instead of a broken desktop flow; the memory budget assumes
  2 GB when the device does not report its memory.
