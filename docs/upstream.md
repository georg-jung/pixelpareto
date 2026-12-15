# Upstream notes (zenjpeg 0.9.0)

Findings worth reporting to [zenjpeg](https://github.com/imazen/zenjpeg).
None of them has been filed yet. Each was verified in this project unless
marked otherwise; re-check against the current zenjpeg release before filing.

1. **Planar YCbCr input convention is documented wrong.**
   `YCbCrPlanarEncoder` docs say Y is 0–255 with centered chroma; the encoder
   expects Y − 128 as well. With the documented convention the output is
   garbage (PSNR ≈ 6 dB). PixelPareto relies on the actual behavior
   (`crates/pixelpareto-core/src/encode.rs`); if upstream changes it, the
   precision tests fail.
2. **`HybridMaxCompression` equals `HybridProgressive` on large 4:4:4
   images.** The rate-distortion stage keeps raw DCT only up to
   `MAX_RDO_RAW_DCT_BYTES` (128 MiB); a 24 MP 4:4:4 image needs 144 MB, so
   both presets fall back to the same single-pass trellis and produce
   byte-identical output. A configurable cap or a streaming RDO would make
   the high-effort preset useful for camera-sized images.
3. **Adaptive quantization is computed and discarded** in that fallback
   path (legacy trellis with `AqCoupling::OFF`): output is byte-identical
   with AQ on or off, ~3–5 % of encode time wasted.
4. **Legacy AC trellis performance** (`encode/trellis/ac.rs`): per-block
   recomputation of `1/q²` tables and `powf` constants, a second integer
   division pass, no early exit for empty blocks, a dense O(n²) lookback,
   and no SIMD on any platform. It is ~70 % of balanced encode time on
   24 MP. (Analysis by Gemini 4 Neon; the hot-path share matches our
   fast/balanced timings.)
   **Measured (2026-12-15):** a conservative scalar cleanup of
   `trellis_quantize_block_with_max_dc` (cache the `1/q²` table and `powf`
   constants per quantization table, divide once, exit early for all-zero
   blocks, visit only nonzero predecessors in the same order, hoist
   loop invariants) produced **byte-identical** output on 12 real 24 MP
   Lightroom exports × 4 settings and sped up the whole encode by 1.28×
   natively (4:4:4) and 1.22–1.25× in WASM (2.11 s → 1.73 s per photo).
   No effect on 4:2:0/4:2:2, which use the newer RDO trellis. SIMD or
   algorithmic changes would be needed for more. The prototype was not
   applied to PixelPareto (it would mean maintaining a fork).
5. **No wasm32 SIMD arm in `LinearDispatch`** (`encode/linear_lut.rs`): the
   f32 linear RGB → YCbCr path is scalar on wasm32 while NEON/AVX2 are
   vectorized (PixelPareto now bypasses it via planar input).
6. **Extended XMP splitting** (`encode/extras.rs`) cuts the packet at byte
   boundaries instead of following XMP Part 3 (standard packet with
   `xmpNote:HasExtendedXMP` plus GUID-addressed chunks). PixelPareto writes
   its own segments and never emits Extended XMP.
7. **`sharp_yuv` / gamma-aware downsampling** had no effect on f32 input in
   our tests (not verified in depth).
