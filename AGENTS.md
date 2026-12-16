# AGENTS.md

Guidance for AI coding agents (and humans) working on PixelPareto.

## What this is

A local-first, static web app that converts folders of photographers'
TIFF exports into perceptually optimized JPEGs next to the originals, with
their metadata. Rust core compiled to WebAssembly; TypeScript UI without a
framework; a native CLI shares the core. License: AGPL-3.0-or-later (the
encoder, zenjpeg, is AGPL).

Read `docs/architecture.md` first (5 minutes), then the doc for the area you
touch: `docs/pipeline.md`, `docs/metadata.md`, `docs/decisions.md`.

## Commands

```bash
make help        # list everything
make test        # cargo test --workspace + vitest
make lint        # rustfmt check, clippy -D warnings, biome, tsc
make e2e         # Playwright with the real WASM encoder
make dev         # build WASM, run the app with hot reload
make bench       # native speed / quality-size benchmarks
```

Toolchains are pinned: Rust in `rust-toolchain.toml` (incl. the
wasm32 target), Node in `web/.nvmrc`, npm via `web/package-lock.json`.
Tests that need ExifTool, libtiff (`tiffcp`) or libjpeg-turbo (`djpeg`) skip
when the tool is missing; CI sets `PIXELPARETO_REQUIRE_TOOLS=1` and
`PIXELPARETO_REQUIRE_EXIFTOOL=1` so they must run there.

## Rules

- **Never weaken the invariants** in `docs/architecture.md` (source files
  read-only, atomic outputs, full precision, no linear/gamma confusion,
  profiles for non-sRGB, no storage tags copied, GPS removed everywhere when
  off, no network, no persisted file names).
- **Every exposed setting must change the output.** If you add one, extend
  `tests/pipeline.rs::every_encoder_setting_changes_the_output` or an
  equivalent test, and document it in the UI explanation.
- **Cross-language contracts change together**: settings JSON, WASM ABI,
  report JSON, error codes, naming rules (shared vectors in
  `testdata/naming-cases.json`).
- **Validate with independent tools**, not round trips through our own code:
  ExifTool for metadata, libjpeg-turbo for JPEG decoding, libtiff for TIFF
  variants, kamadak-exif for Exif parsing.
- **Untrusted input:** all parsers are bounded and must not panic; keep the
  proptest fuzz tests passing and add a case for every parser bug.
- **No personal data in the repo:** synthetic fixtures only
  (`pixelpareto gen-fixture`, `scripts/make-metadata-fixtures.sh`). Never
  commit real photos, absolute paths, or real camera serials/GPS.
- zenjpeg's `optimization(...)` presets are `#[doc(hidden)]` API; it is used
  only in `encode.rs`. After a zenjpeg update, run the full test suite and
  `make bench` and compare with `docs/benchmarks.md`.
- Keep modules focused; prefer straightforward code over abstractions. Write
  down non-obvious decisions in `docs/decisions.md`.

## Where things are

| Task | Start here |
|---|---|
| New input format or TIFF variant | `crates/pixelpareto-core/src/decode.rs`, `tests/pipeline.rs`, `tests/external_tools.rs` |
| Color/profile behavior | `src/color.rs` (+ its tests), `docs/pipeline.md#color` |
| Encoder settings | `src/settings.rs`, `src/encode.rs`, `web/src/settings/` |
| Metadata policy | `src/metadata/`, `docs/metadata.md`, `tests/metadata_*.rs` |
| Batch behavior in the browser | `web/src/batch/`, `web/src/fs/`, `web/test/unit/`, `web/test/e2e/` |
| UI | `web/src/ui/` (see `web/README.md`) |
| Editor export guides, Lightroom preset | `web/src/ui/export-guide.ts`, `docs/editors.md` (sources; re-verify per editor release) |
| Benchmarks, encoder comparisons | `crates/pixelpareto-cli/src/bench/`, `docs/benchmarks.md` |
| CI | `.github/workflows/ci.yml` |
