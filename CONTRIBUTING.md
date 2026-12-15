# Contributing

Thanks for helping. PixelPareto is AGPL-3.0-or-later; contributions are
accepted under the same license.

1. `make setup`, then `make test` and `make e2e` should pass before you start.
2. Read `AGENTS.md` (also for humans) and `docs/architecture.md`.
3. Keep changes focused. Add tests that assert the property you care about
   (precision, metadata, file safety), ideally checked by an independent tool.
4. `make lint` must be clean. CI also runs coverage (core ≥ 85% lines),
   cargo-deny and the browser tests.
5. Record non-obvious decisions in `docs/decisions.md`.
6. Never add personal photos or real metadata to the repository.

Bug reports: please include the browser and OS, the TIFF/PNG variant
(`tiffinfo` output or the export settings), and what you expected. Do not
attach private photos; a synthetic reproduction (`pixelpareto gen-fixture`)
is ideal.
