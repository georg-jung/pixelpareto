# Architecture

```
┌──────────────────────── browser (static files) ────────────────────────┐
│ web/  Vite + TypeScript, no UI framework                               │
│                                                                        │
│  UI (DOM) ── controller ── pool ──► Web Worker × N ──► pixelpareto.wasm │
│     │            │          (bounded,   (one file     (C ABI, JSON in/  │
│  settings     fs adapter     backpressure) at a time)   out)            │
│  (localStorage) (File System Access API / download fallback)           │
└────────────────────────────────────────────────────────────────────────┘
┌──────────────────────────── Rust workspace ────────────────────────────┐
│ crates/pixelpareto-wasm   raw C ABI over the core (~150 lines)          │
│ crates/pixelpareto-cli    `pixelpareto` binary: convert, gen-fixture,   │
│                           bench; native threads across files           │
│ crates/pixelpareto-core   everything that touches pixels or metadata    │
│   decode · orientation · color · encode · metadata/ · metrics ·        │
│   pipeline · naming · settings · synth                                 │
└────────────────────────────────────────────────────────────────────────┘
```

## Boundaries

| Module | Responsibility | Must not |
|---|---|---|
| `decode` | Container parsing → stored code values, source facts | convert color, reduce precision, orient |
| `orientation` | Make pixels upright | touch metadata |
| `color` | Identify profile, choose ICC to embed, optional sRGB conversion | encode, write segments |
| `encode` | Settings → zenjpeg, carrier conversion, bare JPEG | write metadata |
| `metadata` | Read TIFF/Exif structures, decide what to keep, write segments | touch pixels |
| `metrics` | Optional PSNR/SSIMULACRA2 | influence the output |
| `pipeline` | Order the stages, timings, report | contain format logic |
| `naming` | Output names for a directory listing | do I/O |
| `settings` | The JSON contract with the UI | — |
| `synth` | Deterministic test images, TIFF writers | be used in production paths |

The core is synchronous, single-threaded per file and does no I/O except
through byte slices, so it runs unchanged natively, in WASM and (later) in a
Tauri app. Parallelism lives in the callers (CLI threads, web worker pool).

## Offline web app

On secure origins, production and test builds register `./sw.js` for the
app's own directory. Vite hashes the worker source and static output and
lists the files to cache, including the encoder, worker, licenses and
Lightroom preset. Source maps are excluded. Only installation writes to
the cache. The worker serves same-origin GETs for the app shell and listed
assets. User files never pass through it. Updates wait for a user-requested
reload or for the old tabs to close. Both the update button and the reload
wait until the batch is idle, including cancellation cleanup.

## Contracts that span languages

- **Settings JSON** (`settings.rs`): camelCase, unknown fields rejected,
  missing fields default. Mirrored in `web/src/settings/`.
- **WASM ABI** (`crates/pixelpareto-wasm/src/lib.rs`): `pp_alloc`,
  `pp_convert`, `pp_result_*`, `pp_free`, `pp_info`; imports `pp_now`,
  `pp_progress`, `pp_panic`. Mirrored in `web/src/worker/`.
- **Conversion report JSON** (`pipeline.rs::ConversionReport`), consumed by
  the UI and written by `pixelpareto convert --report`.
- **Error codes** (`error.rs::Error::code`), stable strings the UI groups by.
- **Naming rules**: Rust and TypeScript implementations share
  `testdata/naming-cases.json`.

Change both sides together and extend the shared tests.

## Invariants (do not break)

1. Source files are only read. Outputs appear atomically or not at all.
2. Pixels reach the encoder at source precision; no 8-bit intermediate.
3. Gamma-encoded values are never treated as linear.
4. A non-sRGB output always carries its ICC profile.
5. Metadata describing the source file's storage is never copied; GPS and
   other private data are removed from every container when switched off.
6. Every user-visible setting changes the output (tested), and every report
   statement is true of the written file.
7. No network access at runtime; no image data or file names are persisted.

## Further reading

- [pipeline.md](pipeline.md) — stage details, color, naming, memory
- [metadata.md](metadata.md) — metadata policy
- [decisions.md](decisions.md) — why things are the way they are
- [testing.md](testing.md) — test layers and what they prove
- [benchmarks.md](benchmarks.md) — measured speed and compression
- [upstream.md](upstream.md) — zenjpeg findings worth reporting upstream
- [deployment.md](deployment.md) — GitHub Pages / Cloudflare
