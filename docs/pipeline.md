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
  floating-point (16-bit half and 32-bit float, any predictor) and signed
  samples, JPEG-in-TIFF, other bit depths, multi-channel/layered files, PNGs
  that declare a non-sRGB space via cICP or gAMA without an ICC profile.
- **Multi-page TIFFs** (masks, reduced-resolution pages): only the first
  page is read.
- **Alpha:** an ExtraSamples channel declared as alpha (associated or
  unassociated) is dropped when fully opaque, otherwise composited onto
  white in the stored space (JPEG has no transparency) and reported. An
  extra channel without that declaration is ignored, never composited.
- **WhiteIsZero** grayscale is inverted once (by the `tiff` crate).
- **ZIP fast path:** striped Deflate TIFFs (the Lightroom layout)
  are decoded by `decode/strips.rs` straight into the sample buffer, with
  byte order and predictor fixed in one pass; other layouts, and any strip
  that does not inflate cleanly, use the `tiff` crate. The samples are the
  same as libtiff's for every tested layout (decisions.md #12).
- **Limits:** 120 MP, 65 500 px per side (libjpeg's and zenjpeg's decoder
  limit, below JPEG's field maximum of 65 535), 2 GB per file. Dimensions
  are checked from the TIFF directory before the decoder allocates.
  Lightroom writes uncompressed exports as a single strip (144 MB for
  24 MP, 272 MB for 45 MP); strips up to the full image size are accepted.
- **Known gap:** tiled TIFFs with separate color planes whose tiles do not
  divide the image are rejected (a `tiff` crate bug mis-decodes them).
- **Color profile and orientation** are read from the image directory
  itself, so a metadata block that fails our stricter parser can never
  turn a wide-gamut image into "sRGB" or drop its rotation.
- **PNG color declarations** in order of precedence (PNG 3rd edition):
  cICP (only full-range sRGB is accepted), iCCP (an unusable profile falls
  through), sRGB, then gAMA/cHRM (only sRGB-like values are accepted). XMP
  in compressed iTXt is decompressed with a 16 MiB bound.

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

**Tone curves unsuited to an 8-bit SDR JPEG** (decisions.md #20): a
profile with a linear curve (darktable's linear Rec.709/Rec.2020/ProPhoto)
is embedded as is with a warning that suggests a gamma-encoded output
profile or Convert to sRGB; with Convert to sRGB a 16-bit source converts
and there is no warning. An 8-bit linear source is banded already and is
warned about either way. A PQ or HLG profile (by its `cicp` tag or the
shape of its curves) always gets a warning: it is never tone-mapped.

**Convert to sRGB** (optional): matrix/TRC profiles are converted exactly in
f64/f32: source curve → linear → 3×3 matrix (both profiles' PCS-adapted
colorants) → sRGB curve, relative colorimetric, per-channel clipping of
out-of-gamut colors, 16-bit result. LUT-based profiles use moxcms
(perceptual intent). Gray converts to gray.

## Encode (`encode.rs`)

RGB: the stored code values are converted to planar f32 YCbCr (JFIF/BT.601
full-range matrix on 0–255-scaled code values, all planes centered, i.e.
Y − 128) and fed to zenjpeg's planar encoder in bands of rows. JPEG's YCbCr
transform is defined on code values, so this is exactly what a JPEG of any
RGB color space must contain, at full 16-bit precision.

Gray: zenjpeg receives `GrayF32Linear` rows computed as
`srgb_eotf(code_value)` from an exact lookup table; its internal sRGB OETF
(f32) inverts that, so the DCT sees the code values. The curve is only a
numerical carrier. See `docs/decisions.md` decision 2.

Settings mapping and verified effects: module docs of `encode.rs` and
`tests/pipeline.rs::every_encoder_setting_changes_the_output`.

**Quality scale.** zenjpeg's quality is jpegli-derived: it maps to a
perceptual (butteraugli-like) distance, so the same number gives roughly the
same visible loss on different images. It is not libjpeg's or Photoshop's
scale. On 12 real 24 MP Lightroom exports, the default (quality 87, 4:4:4)
gives a median SSIMULACRA2 of 82.3 at about 3.8 MB (high quality;
differences visible only on close inspection).

## Metadata (`metadata/`)

See [metadata.md](metadata.md). The JPEG gets: APP1 Exif (photographic tags,
rebuilt storage tags, orientation 1, real dimensions), APP1 XMP (filtered,
≤ 64 KB, never Extended XMP), APP2 ICC (chunked), APP13 IPTC (filtered);
JFIF APP0 only when there is no Exif block.

## Quality measurement (`metrics.rs`)

Optional. With relaxed SIMD it roughly triples conversion time for 24 MP
images in the browser; the plain SIMD128 build that Safari gets measures
about five times slower than the relaxed build (docs/benchmarks.md, decisions.md #16).

- **Reference:** the exact code values handed to the encoder (upright, after
  the optional sRGB conversion, at source bit depth). The measurement
  therefore covers JPEG encoding loss only.
- **Distorted:** the JPEG decoded to 8-bit RGB by zenjpeg, as a viewer would.
- **PSNR:** over all channels in code-value space normalized to 0–1,
  capped at 100 dB (identical images).
- **SSIMULACRA 2.1** (fast-ssim2): both images are
  interpreted as sRGB. For wide-gamut images this is an approximation (the
  score then describes loss in that space's code values). Images taller
  than 1024 rows are computed in 512-row strips to bound memory, which can
  differ from a whole-frame computation by ~0.02 points.

## Naming and file safety

Rules in `naming.rs` (Rust) and `web/src/batch/naming.ts` (TypeScript),
both tested against `testdata/naming-cases.json`:

- `photo.tif` → `photo.jpg`; if two inputs would map to the same name
  (case- and Unicode-normalization-insensitive), both keep their full name:
  `photo.tif.jpg`, `photo.png.jpg`; remaining clashes get ` (2)`, ` (3)`, …
- Existing output: **skip** (default), **keep both** (next free ` (n)`), or
  **replace** (overwrites the existing JPEG under its existing spelling).
- Outputs are written to `.<name>.jpg.<token>-<n>.pixelpareto-partial`
  (`<token>`: process id or random per-tab token) and renamed when
  complete. Stale partial files from an interrupted run are deleted at the
  start of the next one; only names of exactly this shape are ever deleted
  (shared vectors in `testdata/partial-cases.json`). Sources are never opened for writing.
- The input set is enumerated once per batch, so files the batch creates are
  never ingested.

## Memory

Per file (24 MP, 16-bit RGB, uncompressed TIFF): input buffer 144 MB
(released right after decoding), decoded samples 144 MB, zenjpeg's
coefficient buffers and trellis state ~150–250 MB, 4.6 MB staging buffer.
Measured peak WASM memory of one conversion: 322 MiB on a fresh instance,
~650–700 MiB with measurement or target search. The web app runs every file
on a fresh worker and admits it by estimated memory (decisions.md #13).

The comparison view (`preview.rs`) keeps the prepared samples (144 MB at
24 MP, 16-bit) and an 8-bit decode of the last JPEG (72 MB) between
encodes, plus the encoder's working memory while encoding. Unlike a batch
without measurement it keeps the pixels during the encode, so its peak is
somewhat above a batch worker's. While a measurement runs, a second worker
holds another prepared copy and the measurement's working memory (about a
measuring batch worker), and the page briefly holds the JPEG on its way
there; the worker is terminated afterwards. "Find your sweet spot" keeps a
second 8-bit decode (the earlier encode of a pair, 72 MB; the measured
peak rises by 36 MiB, decisions.md #19) instead and measures nothing. The
view hands the page only display pixels: an overview of at most 2560 px
and crops of the visible area.
