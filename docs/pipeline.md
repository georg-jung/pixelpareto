# Image pipeline

What happens to one file, in order. Code: `crates/pixelpareto-core/src/pipeline.rs`.

```
file bytes ─► decode ─► orientation ─► color ─► encode ─► metadata ─► (measure)
             TIFF/PNG    pixels made    profile   zenjpeg    Exif/XMP/     PSNR,
             code values upright        handling  f32 input  IPTC/ICC      SSIMULACRA2
```

## Decode (`decode.rs`)

- **Supported:** TIFF (uncompressed, LZW, Deflate/"ZIP", PackBits; horizontal
  predictor; strips or tiles; chunky or planar; II or MM; BigTIFF) and PNG,
  with 8- or 16-bit unsigned gray or RGB, with or without alpha.
- **Output:** samples exactly as stored — *code values* in the file's color
  space, at the file's bit depth. Nothing is converted to 8 bits and nothing
  is linearized here.
- **Rejected with an explanation:** CMYK, Lab, YCbCr and palette TIFFs,
  floating-point and signed samples, JPEG-in-TIFF, other bit depths,
  multi-channel/layered files, PNGs that declare a non-sRGB space via cICP or
  gAMA without an ICC profile.
- **Alpha:** dropped when fully opaque; otherwise composited onto white in the
  stored space (JPEG has no transparency) and reported.
- **Limits:** 120 MP, 65 535 px per side (JPEG's limit), 2 GiB per file.
  Dimensions are checked from the TIFF directory before the decoder
  allocates. Lightroom writes uncompressed exports as a single strip
  (144 MB for 24 MP), which is within the decoder's buffer limits.

## Orientation (`orientation.rs`)

EXIF orientation 2–8 is applied to the pixels (lossless reordering). The
output is upright with orientation 1, so viewers that ignore EXIF
orientation still show it correctly. Lightroom normally bakes orientation
into the pixels already and writes 1.

## Color (`color.rs`)

Invariants:

1. **Never interpret gamma-encoded values as linear.** The pipeline carries
   code values; the only transfer-function math is (a) the exact-EOTF
   carrier into the encoder (below) and (b) explicit conversion to sRGB when
   requested.
2. **The output's color space is stated by its ICC profile.** Recognized
   standard profiles (sRGB, Display P3, Adobe RGB, ROMM ProPhoto, gray with
   sRGB curve) are replaced by numerically equivalent CC0 compact profiles;
   anything else is embedded as is.
3. **Wide-gamut output always carries its profile**, even when profiles are
   switched off, because without it every viewer would show it as sRGB.
4. **Untagged sources stay untagged** and are treated as sRGB (what every
   viewer does). A profile that cannot be parsed or does not match the pixel
   layout is dropped with a warning and the image is treated as sRGB.

Profile recognition evaluates the profile's tone curves and primaries in
f64 (tolerances in decisions.md #3); it does not trust names. Adobe's
ProPhoto (pure gamma 1.8) is deliberately *not* matched to the ROMM compact
profile (linear toe); its original profile is kept.

**Convert to sRGB** (optional): matrix/TRC profiles are converted exactly in
f64/f32: source curve → linear → 3×3 matrix (both profiles' PCS-adapted
colorants) → sRGB curve, relative colorimetric, per-channel clipping of
out-of-gamut colors, 16-bit result. LUT-based profiles use moxcms
(perceptual intent). Gray converts to gray.

## Encode (`encode.rs`)

zenjpeg receives `RgbF32Linear` (or `GrayF32Linear`) rows computed as
`srgb_eotf(code_value)` from an exact lookup table, in bands of 64 rows. Its
internal sRGB OETF (f32) inverts that, so the DCT sees the source's code
values at full precision. This works for every RGB color space because the
curve is only a numerical carrier. JPEG's YCbCr transform is defined on code
values, so this is exactly what a JPEG of that color space must contain.

Settings mapping and verified effects: module docs of `encode.rs` and
`tests/pipeline.rs::every_encoder_setting_changes_the_output`.

**Quality scale.** zenjpeg's quality is jpegli-derived: it maps to a
perceptual (butteraugli-like) distance, so the same number gives roughly the
same visible loss on different images. It is not libjpeg's or Photoshop's
scale. On real 24 MP Lightroom exports, the default 90 gives SSIMULACRA2 of
roughly 83–87 (high quality; differences visible only on close inspection).

## Metadata (`metadata/`)

See [metadata.md](metadata.md). The JPEG gets: APP1 Exif (photographic tags,
rebuilt storage tags, orientation 1, real dimensions), APP1 XMP (filtered,
≤ 64 KB, never Extended XMP), APP2 ICC (chunked), APP13 IPTC (filtered);
JFIF APP0 only when there is no Exif block.

## Quality measurement (`metrics.rs`)

Optional (it roughly triples conversion time for 24 MP images).

- **Reference:** the exact code values handed to the encoder (upright, after
  the optional sRGB conversion, at source bit depth). The measurement
  therefore covers JPEG encoding loss only.
- **Distorted:** the JPEG decoded to 8-bit RGB by zenjpeg, as a viewer would.
- **PSNR:** over all channels in code-value space normalized to 0–1.
- **SSIMULACRA 2.1** (fast-ssim2, bit-exact port): both images are
  interpreted as sRGB. For wide-gamut images this is an approximation (the
  score then describes loss in that space's code values). Computed in
  512-row strips to bound memory.

## Naming and file safety

Rules in `naming.rs` (Rust) and `web/src/batch/naming.ts` (TypeScript),
both tested against `testdata/naming-cases.json`:

- `photo.tif` → `photo.jpg`; if two inputs would map to the same name
  (case- and Unicode-normalization-insensitive), both keep their full name:
  `photo.tif.jpg`, `photo.png.jpg`; remaining clashes get ` (2)`, ` (3)`, …
- Existing output: **skip** (default), **keep both** (next free ` (n)`), or
  **replace** (overwrites the existing JPEG under its existing spelling).
- Outputs are written to `.<name>.jpg.pixelpareto-partial` and renamed when
  complete. Stale partial files from an interrupted run are deleted at the
  start of the next one. Sources are never opened for writing.
- The input set is enumerated once per batch, so files the batch creates are
  never ingested.

## Memory

Per file (24 MP, 16-bit RGB, uncompressed TIFF): input buffer 144 MB
(released right after decoding), decoded samples 144 MB, zenjpeg's
coefficient buffers and trellis state ~150–250 MB, 4.6 MB staging buffer.
Measured peak WASM memory per worker: ~500 MB (scripts/bench-wasm.mjs). A
WASM instance never returns memory to the OS, so each worker keeps its peak;
the web app sizes the worker pool accordingly.
