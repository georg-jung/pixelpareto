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
   with AQ on or off, ~3–5 % of encode time wasted natively and ~10–16 % in
   WASM (V8, x86-64). Skipped on the fork branch described under item 8.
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
   No effect on 4:2:0/4:2:2, which use the newer RDO trellis.
   **Exact SIMD on top (2026-12-15):** vectorizing the DP across 4
   predecessor positions (`wide::f32x4`: NEON, SSE, wasm SIMD128) with
   structure-of-arrays predecessor slots, a per-rate-table lookup of exact
   integer rates indexed by `63 − zero_run`, the scalar per-lane evaluation
   order `((rate + dist) + zero_run_dist) + prev_cost`, and a reduction that
   picks the lexicographically first `(j, k)` among lanes holding the
   minimum (the scalar first-minimum tie-break). Still **byte-identical**
   on the same 48 outputs and on 20,000 random blocks against the reference
   implementation. Whole encode vs stock 0.9.0, balanced 4:4:4: native
   (Apple Silicon) 1.55× at q90 and 1.69× at q95; WASM 1.57× on a detailed
   photo (2.09 s → 1.33 s), 1.25× on a low-detail one (short DP chains).
   **Reworked for upstream (2026-12-15):** branch
   `perf/ac-trellis-simd-v2` (one commit on zenjpeg v0.9.1) replaces both
   prototypes after a review by Gemini 4 Neon. It uses zenjpeg's own SIMD
   stack (archmage `incant!` + `#[magetypes]` generic `f32x4`; no `wide`
   dependency), builds the rate lookup and `powf` constants once per
   encode in `TrellisContext` and the `1/q²` table once per strip
   (no thread-local caches), and computes quotients unsigned, so
   saturated input (`±inf` float pixels) no longer overflows. Still
   **byte-identical** to stock v0.9.1: 42 native and 36 wasm32+simd128
   encodes of 24 MP 4:4:4 images (12 real exports, 2 synthetic, q85–q95),
   plus unit tests against the v0.9.1 code on random blocks, exact ties
   and every SIMD tier (x86-64 AVX2 in the fork's CI). Balanced 4:4:4,
   three 24 MP images (two photos, one synthetic), q85–q95, encode stage,
   single thread on Apple Silicon P-cores: native **0.36–0.69 s per image
   vs 0.55–1.51 s stock**, 1.37–2.17× faster (1.75× overall; ~1.5× at q85,
   ~1.7× at q90, ~1.9× at q95) and **1.11–1.33× faster than
   `perf/ac-trellis-simd`** (1.21×); WASM (V8) 0.68–1.16 s vs 1.03–2.34 s
   stock, 1.40–1.93× (1.64×) and 1.16–1.24× vs `perf/ac-trellis-simd`
   (ratios from cycle counters; wall times agree). Its scalar tier alone is
   ~4× faster than the v0.9.1 code per block.
   The branches live on the fork
   [georg-jung/zenjpeg](https://github.com/georg-jung/zenjpeg)
   (`perf/ac-trellis-simd-v2`; the older prototypes
   `perf/ac-trellis-scalar-cleanup` and `perf/ac-trellis-simd` stay for
   reference). PixelPareto still uses the crates.io release: adopting them
   would mean depending on and maintaining a fork.
   Against zenjpeg's newer rate-distortion trellis (cap raised), the SIMD
   legacy trellis is 1.22–1.36× faster at 24 MP 4:4:4 for ~0.7 % more bytes
   at equal SSIMULACRA2; see `docs/benchmarks.md` ("Trellis paths
   compared").
5. **No wasm32 SIMD arm in `LinearDispatch`** (`encode/linear_lut.rs`): the
   f32 linear RGB → YCbCr path is scalar on wasm32 while NEON/AVX2 are
   vectorized (PixelPareto now bypasses it via planar input).
6. **Extended XMP splitting** (`encode/extras.rs`) cuts the packet at byte
   boundaries instead of following XMP Part 3 (standard packet with
   `xmpNote:HasExtendedXMP` plus GUID-addressed chunks). PixelPareto writes
   its own segments and never emits Extended XMP.
7. **`sharp_yuv` / gamma-aware downsampling** had no effect on f32 input in
   our tests (not verified in depth).
8. **Per-block overhead around the vectorized trellis** (2026-12-21,
   profiled with PixelPareto as the caller on zenjpeg `main`, which already
   has the SIMD AC trellis of item 4): repeated setup per block in the AC
   trellis, a scalar DC trellis, a scan over all 63 coefficients per
   progressive scan, software `fmaf` in the AQ pre-erosion on wasm32, and
   full setup for blocks whose AC rounds to zero. Fixed on the fork branch
   `claude/optimistic-turing-eqxybn`; timings are in its pull request.
   Not worth it: pruning the trellis search. Fewer candidates per
   coefficient gave no measurable speedup, and a lookback of 8 costs 5–6 %
   in size at equal SSIMULACRA2 (6 photos, 0.7 MP).
