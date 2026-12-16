# Architecture

```
┌──────────────────────── browser (static files) ────────────────────────┐
│ web/  Vite + TypeScript, no UI framework                               │
│                                                                        │
│  UI (DOM) ── controller ── pool ──► Web Worker × N ──► pixelpareto.wasm │
│     │            │          (bounded,   (one file     (C ABI, JSON in/  │
│  settings     fs adapter    memory      at a time)    out)              │
│                             budget)                                     │
│  (localStorage) (File System Access API / download fallback)           │
└────────────────────────────────────────────────────────────────────────┘
┌──────────────────────────── Rust workspace ────────────────────────────┐
│ crates/pixelpareto-wasm   raw C ABI over the core (~150 lines)          │
│ crates/pixelpareto-cli    `pixelpareto` binary: convert, gen-fixture,   │
│                           bench; native threads across files           │
│ crates/pixelpareto-core   everything that touches pixels or metadata    │
│   decode · orientation · color · encode · metadata/ · metrics ·        │
│   pipeline · preview · naming · settings · synth                       │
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
| `preview` | Comparison view: encode one prepared image repeatedly, display pixels | influence the output |
| `naming` | Output names for a directory listing | do I/O |
| `settings` | The JSON contract with the UI | — |
| `synth` | Deterministic test images, TIFF writers | be used in production paths |

The core is synchronous, single-threaded per file and does no I/O except
through byte slices, so it runs unchanged natively, in WASM and (later) in a
Tauri app. Parallelism lives in the callers (CLI threads, web worker pool).

The WASM module ships in two builds of the same code: SIMD128, and SIMD128
plus relaxed SIMD (`pixelpareto-relaxed.wasm`), which the page loads where
the engine supports it (decisions.md #16).

## Offline web app

On secure origins, production and test builds register `./sw.js` for the
app's own directory (`web/sw.js`; the build prepends the version and the
precache list from `web/precache.ts`). The list holds every shipped file
(encoder, worker, licenses, Lightroom preset, icons) with its SHA-256;
source maps and hidden files are excluded.

- **Install** fetches each file bypassing the HTTP cache, rejects any whose
  bytes do not match the build (a deployment in progress), and stores
  redirected responses as plain ones (some hosts redirect `/index.html` to
  `/`, and a redirected response cannot answer a navigation). A failed
  install leaves the previous version in charge.
- **Fetch** answers only same-origin GETs: the shell for the app's entry
  URLs and shipped files (query ignored) from this version's cache, else
  the network. Other navigations, such as nested paths, are not touched. User
  files never pass through it, and only installation writes to the cache.
- **Activate** deletes older versions' caches. Cache names encode the
  scope, so installations under different paths of one origin never delete
  each other's caches.
- **Updates** wait. The notice offers a new version only while no batch
  runs; the page reloads only on the user's click while idle. If the worker
  changes during a batch or from another tab, the tab says so and waits for
  the user to reload.

## Contracts that span languages

- **Settings JSON** (`settings.rs`): camelCase, unknown fields rejected,
  missing fields default. Mirrored in `web/src/settings/`.
- **WASM ABI** (`crates/pixelpareto-wasm/src/lib.rs`): `pp_alloc`,
  `pp_convert`, `pp_result_*`, `pp_free`, `pp_info`, and for the comparison
  view `pp_preview_open`, `pp_preview_encode`, `pp_preview_measure`,
  `pp_preview_keep`, `pp_preview_render`, `pp_preview_close`; imports `pp_now`,
  `pp_progress`, `pp_panic`. Mirrored in `web/src/worker/` (`wasm.ts`,
  `protocol.ts`).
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
