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
Compact preset. Content-adaptive rules were not adopted: no published,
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
  file a batch writes with the same settings (the size is tested to match
  exactly). A
  change of color handling re-reads the photo instead of keeping a second
  copy of the pixels.
- **Measuring is a separate step.** SSIMULACRA2 in WASM costs about 2 s per
  megapixel, several times the encode. The size and pixels appear when the
  encode finishes; the metrics follow.
- **Cancellation.** A WASM call cannot be interrupted without shared
  memory (needs cross-origin isolation, see 8). Changes are debounced; the
  worker drops queued requests that newer ones replace; outdated results
  are not measured (an outdated encode that finishes is shown, labelled,
  because the worker's pixels now are that JPEG). A plain encode already
  running finishes. A running
  measurement or target search is abandoned by terminating the worker and
  opening the photo in a new one, which is much faster than waiting.
- **Bounded memory.** The page never holds the full-resolution image: the
  worker renders a whole-image overview (fit size, ≤ 2560 px) and 1:1 crops
  of the visible area plus a margin (≤ 16 MP), as sRGB RGBA. The comparison
  has its own worker (one prepared image plus one 8-bit decode) and is only
  available while no batch runs. It keeps the pixels during encoding, which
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

## 12. Worker memory budget: admission per file, not pool size

**Decision.** The web app does not size its worker pool up front. Shortly
before a file is dispatched, its header is read for the pixel count
(`web/src/batch/dimensions.ts`: classic TIFF, BigTIFF, PNG; a few files
ahead), and `web/src/batch/memory.ts` estimates the peak WASM memory of that
file: `BASE + bytes-per-pixel × pixels`, with separate per-pixel factors for
plain encodes, measurement and target search. The pool
(`web/src/batch/pool.ts`) starts the file only while

    Σ idle workers' high-water marks + Σ running files' max(high-water, estimate)

stays within max(1 GiB, half of `navigator.deviceMemory`) (8 GB assumed
when the browser does not say; Chrome reports at most 8, so the budget is
at most 4 GiB). The worker count is only the upper bound:
cores − 1, at most 6, in auto mode, or the user's choice.

- **High-water marks.** WASM memory never shrinks, so a worker keeps what
  its largest job needed. Workers report `memory.buffer.byteLength` after
  every job; the pool counts that for idle workers and for running files
  still writing their JPEG,
  reuses the smallest idle worker that already has room, and terminates
  other idle workers when that makes the next file fit. A grown idle worker
  is swapped for a fresh one when only that makes the file fit. A worker
  that never converted (its file was skipped or unreadable) keeps its
  previous mark. A worker whose instance crashed is terminated: the
  discarded instance's memory is freed only by garbage collection.
- **Recycling.** A worker whose high-water mark exceeds 2× the median
  estimate of the last 16 files *and* its share of the budget (budget /
  worker count) is terminated after its job: a panorama must not pin 1.2 GB
  for the rest of a batch of 24 MP photos, but a worker that merely grew on
  a 24 MP file among 6 MP ones stays while there is room.
- **No deadlock, no starvation.** A file that does not fit waits at the
  head of the queue; smaller files do not overtake it. Once nothing else
  runs, it starts alone, even if it exceeds the budget on its own.
- **Unknown dimensions.** A file whose header is unreadable, or takes
  longer than 2 s to read, runs alone (its estimate is infinite). The size
  used is the file's size at that read, not at the scan.

**Why.** Before, the pool was sized once for the largest of the 16 largest
files *by byte size*. A highly compressible 100 MP panorama of 6 MB among
sixteen 144 MB 24 MP TIFFs was never sampled, so the pool ran 6 workers
where a pool sized for the panorama would have had 2 (4 GiB / 1860 MiB).
But sizing for the largest image would have slowed every other file of a
mixed batch to that pool size. Admission per file is both safe and faster: the 24 MP photos run
at the full worker count, and only the panorama runs with fewer neighbours
(`web/test/unit/admission.test.ts`, "mixed batch").

**Calibration** (`scripts/measure-wasm-memory.mjs`, Node/V8, synthetic
fixtures from `pixelpareto gen-fixture` plus flat, highly compressible
TIFFs; default settings, target SSIMULACRA2 85):

| Input (16-bit RGB unless noted) | Plain: fresh → reused | Measure | Target | Estimate plain / measure / target |
|---|---:|---:|---:|---:|
| 6 MP, ZIP 29 MB | 110 → 122 MiB | 255 MiB | 267 MiB | 157 / 271 / 282 MiB |
| 24 MP, flat, ZIP 0.4 MB | 296 MiB | 626 MiB | — | 483 / 700 / 746 MiB |
| 24 MP, 8-bit, raw 72 MB | 230 MiB | — | — | 483 MiB |
| 24 MP, raw 144 MB / ZIP 115 MB | 322 → 459 MiB | 656 → 656 MiB | 697 → 697 MiB | 483 / 700 / 746 MiB |
| 50 MP, ZIP 238 MB | 610 → 671 MiB | — | — | 954 MiB |
| 100 MP, flat, ZIP 6 MB / ZIP 471 MB | 1208 → 1399 MiB | 1737 MiB | — | 1860 / 2512 / 2703 MiB |

Model: plain 48 MiB + 19 B/px; measurement 128 MiB + 25 B/px; target 128
MiB + 27 B/px. With the default 4 GiB budget that admits 6 (capped from 8)
plain 24 MP conversions, 5 with measurement or a target, and 4 more 24 MP
photos next to a 100 MP panorama. The estimates are linear while the
measurements grow less than linearly, so they are generous for large
images: the safe direction.

A fresh instance peaks lower than a reused one: the allocator cannot always
place the next file's buffers in the holes the previous file left. A worker
converting alternating 144 MB and 115 MB 24 MP TIFFs grows 322 → 322 → 459
MiB and then stays (the documented ~470 MB per worker); after a 100 MP
panorama it stays at 1250 MiB for every later file. The estimates
therefore cover the reused steady state, not the first job. For ordinary
exports the input size barely matters: the input buffer is released after
decoding and its space reused (0.4 MB vs 144 MB file: 296 vs 322 MiB), and
its effect on fragmentation is in the reused numbers. A file much larger
than its pixels (layered or multi-page TIFF; the decoder reads only IFD0)
is different: while decoding, the whole file and the decoded samples are in
memory: up to 16-bit RGBA (8 B/px) plus its alpha-flattened RGB copy
(6 B/px). The estimate is therefore at least BASE + file size + 14 B/px.
8-bit inputs need less.
Progressive mode, effort, quality 99 and conversion to sRGB left the 24 MP
peak at 322 MiB; forced 4:2:0 lowers it to 289 MiB. `web/test/unit/wasm.test.ts` checks with the real module
that reused conversions stay within the estimate in every mode.

## 13. Things deliberately not done

From a literature review (2026-12): learned pre-filters and denoising
(change the photograph), arithmetic coding and 12-bit JPEG (not decodable by
browsers/common viewers), XYB JPEG (needs ICC-aware decoders), Guetzli-style
per-image table search (slow, metric-optimized), decoder-side deblocking (we
don't control viewers), zenjpeg's experimental `boundary-rd` (gains are at
low quality). Sharp-YUV downsampling for 4:2:0 may be revisited with an A/B
benchmark.
