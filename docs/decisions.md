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

**Verified (spike, 2026-12-15).** WASM build with SIMD128: ~1.2 s for a full
24 MP encode in V8 with default settings. Settings that look like knobs were
checked to change output; see `tests/pipeline.rs::every_encoder_setting_changes_the_output`.

**Known zenjpeg pitfalls we avoid.**
- Its 16-bit input layouts are *linear light* (`Rgb16Linear`). Lightroom's
  16-bit TIFFs are gamma-encoded; feeding them there would be wrong. See
  decision 2.
- `encode_from_ycbcr_planar` produced garbage in 0.9.0 regardless of chroma
  offset convention (spike: PSNR 6 dB). Not used.
- `sharp_yuv`/gamma-aware downsampling had no effect on f32 input in our
  tests. Not exposed.
- Its Extended-XMP splitting cuts packets at byte boundaries, violating XMP
  Part 3. We write all metadata segments ourselves (decision 6).
- `optimization(preset)` is `#[doc(hidden)]`; the encoder adapter
  (`encode.rs`) is the only place that touches it, and tests fail if a
  setting stops having an effect after an update.

## 2. 16-bit precision: the exact-EOTF carrier

**Decision.** Feed zenjpeg `RgbF32Linear` samples computed as
`srgb_eotf(code_value)` with an exact (f64-derived) lookup table. zenjpeg
applies the sRGB OETF internally at f32 precision before its YCbCr
transform, which inverts our step.

**Why.** It gives the encoder the source's full 16-bit precision without an
8-bit intermediate, and it makes the JPEG store the source's *code values*
for any RGB color space (Adobe RGB, ProPhoto, …): the sRGB curve is only a
numerical carrier, not a color interpretation. The ICC profile written into
the JPEG says what the code values mean.

**Evidence.** Spike on a smooth 16-bit gradient at q90: 60.9 dB PSNR in the
smooth area via the carrier vs 53.6 dB with 8-bit input (max error 0.8/255
vs 2.2/255), at a slightly *smaller* file. Regression test:
`tests/pipeline.rs::sixteen_bit_precision_reaches_the_encoder` and
`gamma_encoded_values_are_preserved_not_reinterpreted`.

## 3. Color: identify profiles by what they do; compact CC0 profiles

**Decision.** Recognize standard color spaces by evaluating the source
profile's tone curves and primaries in f64 and comparing them with bundled
CC0 compact profiles from
[Compact-ICC-Profiles](https://github.com/saucecontrol/Compact-ICC-Profiles):
code-value tolerance 1e-3 (≈0.26/255), primaries within 2.5e-3 XYZ. When
equivalent, embed the compact profile (≈0.4–0.7 KB instead of 3+ KB);
otherwise embed the original bytes. Wide-gamut images always carry their
profile, even if the user switched profiles off.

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
it 4:4:4 needs ~4.5% (q85) to ~11% (q90) fewer. Our SSIMULACRA2 sweeps on
synthetic photo-like images (`pixelpareto bench --suite chroma`) are
reported in docs/benchmarks.md. Content-adaptive rules were not adopted: no
published, validated rule exists for JPEG.

## 5. Encoder effort and presets

`Effort` maps to zenjpeg presets: fast = `ZenProgressive` (AQ, no trellis),
balanced = `HybridProgressive` (AQ + empirical trellis; zenjpeg's own
default), max = `HybridMaxCompression` (perceptual multi-pass trellis +
scan search). zenjpeg's claims for trellis (+1.5 SSIMULACRA2 at equal size)
are self-reported and metric-based; our benchmark reproduces the direction
on synthetic content. Effort is an advanced control; presets combine it with
quality, chroma and scan mode.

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

Sources are only ever read. Outputs are written to
`.<name>.jpg.pixelpareto-partial` and renamed when complete (CLI: hard-link
publish, which fails instead of clobbering a file that appeared meanwhile).
Names are planned deterministically from the directory listing
(docs/pipeline.md, "Naming"), so an interrupted batch re-plans to the same
names and, with the default "skip existing" policy, resumes.

## 11. Things deliberately not done

From a literature review (2026-12): learned pre-filters and denoising
(change the photograph), arithmetic coding and 12-bit JPEG (not decodable by
browsers/common viewers), XYB JPEG (needs ICC-aware decoders), Guetzli-style
per-image table search (slow, metric-optimized), decoder-side deblocking (we
don't control viewers), zenjpeg's experimental `boundary-rd` (gains are at
low quality). Sharp-YUV downsampling for 4:2:0 may be revisited with an A/B
benchmark.
