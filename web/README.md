# PixelPareto web app

The browser front end: pick a folder of TIFF exports, convert them in Web
Workers running the Rust/WASM converter, and write the JPEGs next to the
originals. Plain TypeScript and the DOM, no UI framework and no runtime npm
dependencies.

## Commands

Run in `web/` (Node version in `.nvmrc`):

| Command | What it does |
| --- | --- |
| `npm ci` | Install the pinned dev dependencies |
| `npm run build:wasm` | Build the WASM modules (`../scripts/build-wasm.sh`) into `src/wasm/pixelpareto.wasm` and `src/wasm/pixelpareto-relaxed.wasm` (relaxed SIMD; gitignored). Needed before `dev`, `build` and the browser tests |
| `npm run dev` | Vite dev server (the test hook is enabled in dev) |
| `npm run build` | Type check, then production build into `dist/` |
| `npm run typecheck` | `tsc` for app and test code |
| `npm run lint` / `npm run format` | Biome |
| `npm test` | Vitest unit tests (the WASM tests are skipped if the modules are not built) |
| `npm run test:e2e` | Playwright (Chromium). Builds `--mode test` into `dist-test/` and serves it |
| `SCREENSHOTS=1 npx playwright test screenshots` | Regenerate `screenshots/` (`SCREENSHOTS=all` for every state and size) |

`npx playwright install chromium` once before the browser tests.

`dist/` is static and uses relative URLs (`base: './'`), so it works under any
path (GitHub Pages subpath, Cloudflare static assets, any web server). It needs
no special headers. `public/third-party-licenses.html` is generated in CI by
`scripts/third-party-licenses.sh`; the app links to it when present and says so
when it is not (dev builds).

## Layout

```
src/
  main.ts              bootstrap; test hook (test/dev builds only)
  pwa.ts               service worker registration and batch-safe update notice
  capabilities.ts      WASM SIMD, workers, showDirectoryPicker detection
  batch/
    naming.ts          port of crates/pixelpareto-core/src/naming.rs
    dimensions.ts      pixel count from TIFF/BigTIFF/PNG headers
    memory.ts          per-file memory estimates, budget, worker cap
    pool.ts            worker pool: backpressure, memory-budgeted admission
    controller.ts      scan → plan → convert state machine, stats, retry
  fs/
    types.ts           DirectoryAdapter interface, error classification
    fsa.ts             File System Access API adapter (atomic writes)
    fallback.ts        <input webkitdirectory> + downloads (Firefox, Safari)
    drop.ts            drag and drop → handle (Chromium) or file entries
  settings/            Settings model (mirrors settings.rs), presets, localStorage
  worker/
    convert.worker.ts  module worker: one WASM instance, one image at a time
    compare.worker.ts  comparison worker: one prepared image, request queue
    wasm.ts            wrapper around the C ABI of crates/pixelpareto-wasm
    client.ts          main-thread side of a worker
    compare-client.ts  main-thread side of the comparison worker
    protocol.ts        messages and the ConversionReport type
  ui/                  views (h() builder + explicit update functions), styles.css
    settings-panel.ts  sidebar: level switch, Expert controls, locking
    settings-levels.ts Simple and Photographer views over the same settings; Expert's stop shortcuts
    compare-view.ts    the comparison dialog (controls, results)
    compare-stage.ts   the viewer both comparison dialogs share: layers, pan, zoom, renders
    compare-session.ts what is open, debounce, outdated results, worker restarts
    compare-geometry.ts zoom, pan, visible region, crop requests (no DOM)
    sweet-spot.ts      "Find your sweet spot": rounds, calibration, reveal texts (no DOM)
    sweet-spot-view.ts its dialog: two encodes per round, A/B flipping, reveal, next photo
    feedback.ts        beta: feedback URL, the allowlisted diagnostics report (no DOM)
    feedback-view.ts   the feedback link and the diagnostics dialog
test/
  unit/                Vitest
  e2e/                 Playwright
  support/             synthetic TIFF writer, in-memory file system, fake workers
```

### How a batch runs

1. The folder is enumerated once (snapshot); `naming.ts` plans every output
   per directory. Subdirectory names occupy output names too (a folder called
   `print.jpg` makes the JPEG `print (2).jpg`). JPEGs created during the run
   are never inputs. The plan records the options it was made with; Start
   refuses a plan that no longer matches them (the app re-plans first).
2. Start sets a run ID and the `starting` state synchronously, then asks for
   write access, takes the batch lock and removes stale partial files.
   Continuations of an older or superseded operation are ignored.
3. The pool pulls the next file only when a slot is free. The worker
   receives the `File` (a cheap reference) and streams it straight into WASM
   memory, so each input exists in memory once; at most N inputs and N outputs
   are alive for N workers. Inputs above 2,000,000,000 bytes fail with
   `too-large` before anything is allocated. Each file's header is read
   shortly before dispatch, and the pool starts it only while the estimated
   memory of all workers fits a budget; the worker count is the upper bound
   (docs/decisions.md #13).
4. Revoked permission and full disks pause the batch (the file goes back to
   the queue) with an explanation and, for permission, a "Grant access again"
   button that receives focus. A vanished file fails only that file.
5. Every file runs on a fresh worker, terminated afterwards (the only way to
   free WASM memory). A WASM trap (panic, out of memory) fails the file with
   code `crashed`. A worker that cannot start or loses its message channel
   fails its job (`worker-failed`).
6. Cancel terminates the workers, discards conversions that were not yet
   being published, waits for publications already under way (they count as
   written), and removes this run's partial files. Continue converts the
   remaining files of the *same* plan with the *same* settings; "Check folder
   again" makes a new plan that has to be started explicitly.

Settings are stored in `localStorage` under `pixelpareto:settings:v1` as
`{version: 2, settings, prefs}` (`prefs.level` is the sidebar level,
`prefs.sweetSpot` the quality "Find your sweet spot" last chose, or null,
`prefs.sweetSpotPhotos` how many photos (1–5) it rests on,
`prefs.editor` the editor whose export guide is shown) and
validated field by field on load (a newer version too, best effort);
version-1 documents are migrated with their settings unchanged, missing
fields taking the defaults of that time (`settings/store.ts`,
docs/decisions.md #17). The default settings are shared with the Rust core
as `testdata/default-settings.json`. Nothing
about files or folders is stored. (The native folder picker remembers its
last location by itself, keyed by the id `pixelpareto`; that is browser
state, not app storage, and Reset does not clear it.)

### Comparison view

"Compare side by side…" (sidebar, under the quality choice in Photographer
and Expert) or "Compare original and JPEG…" (a file's details) opens one
photo of the plan in a dialog. Not available while a batch runs (the sidebar
entry then says why).

- A separate worker (`compare.worker.ts`) reads the photo (`getFile` only,
  nothing is ever written) and keeps it decoded and color-processed in
  WASM (`pp_preview_*`, `crates/pixelpareto-core/src/preview.rs`).
- Each settings change is debounced (300 ms), then encoded with the batch's
  own pipeline (size and pixels appear), then measured (SSIMULACRA2 and
  PSNR, several times the encode in WASM) in a second, short-lived worker
  that gets the JPEG, so drawing never waits for a measurement. Settings not shown in the dialog
  (metadata) come from the settings panel, so the size is the size of the
  file the batch would write.
- Cancellation: queued requests are replaced by newer ones; an outdated
  encode that still finishes is shown with its settings but not measured.
  A running encode finishes. A running measurement is abandoned by
  terminating its worker; a running target search by terminating the view
  worker and opening the photo again in a new one.
- Display: the worker renders sRGB RGBA, a whole-image overview (fit size,
  ≤ 2560 px) and 1:1 crops of the visible area plus 25%, so memory depends
  on the screen, not the photo. Wide-gamut sources kept in their space are
  converted for display with the core's sRGB conversion (both sides).
  Downscaling averages in linear light. 100% = one photo pixel per device
  pixel. Overviews of all three views, and crops of the original and the
  JPEG, are kept drawn even when hidden, so flipping between them is
  instant; right after a pan, the hidden crop follows once the view is at
  rest.
- Views: split (draggable divider, a `role="slider"`), original, JPEG,
  amplified difference; Fit/100%/200%; drag, wheel or arrow keys pan both
  sides together. Keys on the image: F/1/2 zoom, S/O/J/D views.
- Preset buttons (Smaller files, Balanced, Extra detail) set quality,
  chroma, progressive mode and effort to that preset and turn target mode
  off, to flip between them.
- "Apply to batch" writes quality, target, chroma, progressive, effort and
  color into the settings panel and closes. Closing terminates the worker,
  which frees its memory.

"Find your sweet spot…" (sidebar, under the quality choice at every level;
also the invitation under a new plan) runs two blind A/B rounds over the
detail stops per photo, on up to five photos spread over the plan (a
calibration: "Next photo" after each result), in the same viewer and
worker (docs/ux.md, docs/decisions.md #19).
Per round the worker encodes the smaller stop, sets its decode aside
(`keep`, render layer `kept`) and encodes the larger (layer `jpeg`), so
flipping only draws; which of them is A is random. The candidates use the
panel's settings with only the stop's quality and chroma (what "Use my
sweet spot" then writes). Nothing is measured. The answers unlock once B
was shown. After each photo the recommendation over the finished photos
(the largest result, at five photos the second largest) is remembered as
"Your sweet spot" (Simple's fourth choice). The browser test chooses the
sides by stubbing `Math.random` (0: the smaller stop is A).

## File safety

Sources are only read. Outputs are published as follows (`src/fs/fsa.ts`):

- Each JPEG is written to a per-writer hidden partial file,
  `.<name>.jpg.<token>-<n>.pixelpareto-partial` (a hashed short form when the
  name would exceed 240 bytes), then renamed with `FileSystemHandle.move()`
  after re-checking that the destination is still free. The final name never
  holds a half-written JPEG.
- Without `move()`, or when it reports `NotSupportedError`, the final name is
  written directly; Chromium commits the bytes atomically on `close()`. If
  that fails, the empty reservation is removed only if this run created it
  and it is still empty. Other `move()` errors fail just that file.
- An existing **0-byte** JPEG (an interrupted direct write) is not counted as
  converted: under Skip it is planned as "empty leftover → will be replaced",
  and replaced only while it is still empty. Non-empty files are never
  treated this way.
- Cleanup deletes only partial files this run created, and other writers'
  partial files older than 15 minutes (the CLI's rule). Fresh foreign partials
  may belong to a run in progress and are kept. Nothing else is ever deleted.
  Files that could not be removed are listed in the summary.
- Only one batch runs at a time per browser profile and origin (Web Locks
  API, lock `pixelpareto-batch`); a second tab is told that another tab is
  converting.

**Residual race (documented, not solvable with this API).** The File System
Access API has no "rename only if the destination is absent" and no
exclusive create. Between the final absence check and `move()` (or
`getFileHandle({create: true})` on the direct path) there is a window of a
few milliseconds. If another program creates a file with exactly the same
JPEG name inside that window, it can be replaced (Skip, Keep both) or, on
the direct path, written into. Tabs of this app cannot cause this (lock);
the CLI writing into the same folder at the same moment, or a sync client
materializing the same name, could.

## Privacy guarantees in code

- A Content Security Policy in `index.html` restricts every fetch directive
  (`connect-src` included) to `'self'`. The encoder is compiled once on the
  page and handed to the workers, which fetch nothing. In production builds
  the worker script itself is started from a `blob:` URL so that the page's
  CSP applies to the worker too (a worker loaded from a same-origin URL would
  need its own CSP response header, which GitHub Pages cannot send). The dev
  server loads the worker by URL.
- The browser tests assert that no request leaves the origin during load and
  conversion, and that the worker is started from a fetched blob.
- No web fonts, CDNs or analytics. Only the app's own static files are
  fetched. Links to the site and the feedback form are ordinary links
  (docs/ux.md, "Public beta"). Site links exist only in builds with
  `PP_SITE_URL` set; by default there are none: set `PP_SITE_URL` to the
  site's origin when building for a deployment that has the site (see
  docs/deployment.md). Vite checks for the license list at build time so the link
  also works offline.
- Download mode (Firefox, Safari): choosing a folder may be called an
  "upload" by the browser; the files are only read locally.

## Test hook

Browser tests cannot drive the native folder picker, so a hook lets them hand
an OPFS directory (`navigator.storage.getDirectory()`, a real
`FileSystemDirectoryHandle`) to the app:
`window.__pixelparetoTest.openDirectory(handle, { useMove? })`. It also
exposes the controller and the current settings and preferences.

It is guarded by the build-time constant `__TEST_HOOKS__`, which is true only
for `vite --mode test` and the dev server. In production builds the guarded
block is removed by dead-code elimination (`grep __pixelparetoTest dist/assets/*.js`
finds nothing). Even if it were present it would grant nothing: it only
accepts handles that page script already holds.

## What is automated

- Unit (Vitest): naming against `testdata/naming-cases.json` plus the web
  extensions (directories, partial names); settings validation, persistence
  and migration (v1 → v2, level choice, settings kept exactly); presets,
  detail stops, speeds and photo-information presets, and "Custom"; pool scheduling with fake workers
  (bounded concurrency, pause, resume, cancel, resize, retry, worker
  construction failure); the controller (stale plans, superseded scans,
  overlapping Start, the batch lock, Continue without rescan, publication
  during Cancel, permission loss, disk full, vanished inputs, appearing
  outputs, empty leftovers, worker transport failures, download names); the
  comparison geometry (fit, 100% = device pixel, clamping, zoom anchor,
  crops) and session (debounce, outdated encodes shown but not measured, worker restart
  for outdated target searches, measuring in a second worker, Apply to batch); the
  sweet-spot staircase (every answer path, injected randomness) and reveal
  texts; the calibration (picking order over the folder, around chosen
  photos; the recommendation for 1–5 photos with ties and the exception;
  coverage texts; savings with estimated sizes and the estimate for the
  photos to convert; `sweetSpotPhotos` validation and migration); the FSA
  adapter against a contract-faithful in-memory file system with
  per-step failures and interleavings (a competing writer, cancellation at
  each awaited step, missing or failing `move()`, empty reservations, long
  names, stale vs. fresh partials); the WASM wrapper (size limit before
  allocation, allocation ownership, traps) and the real module.
- Browser (Playwright, Chromium at 1440×900, layout/a11y/keyboard also at
  1024×768 and 390×844): startup with real WASM; real conversions through
  workers into OPFS (names, collisions, existing files, valid JPEGs decoded by
  `createImageBitmap`, sources byte-identical); re-runs skip finished files;
  keep-both and replace; invalid files fail while others succeed, retry;
  cancel keeps foreign partials and Continue (no reload) finishes without
  duplicates under Keep both; the no-`move()` write path; subfolders; quality
  measurement; target-SSIMULACRA2 mode; the landing's editor choice (actions
  per editor, no layout shift, remembered across reloads, the Lightroom
  Classic preset downloads online and offline) and each editor's export
  guide; the Lightroom-style metadata fixture
  (`crates/pixelpareto-core/tests/fixtures/metadata/lr-le.tif`: Exif kept,
  GPS IFD and place names gone, checked by parsing the JPEG); settings
  persistence, corrupt storage, reset; presets; the three levels (new users
  in Simple, Customize → Photographer, level persists, switching changes no
  setting, an old custom document opens in Expert unchanged, hidden quality
  check note, brief summary and columns); settings lock, pause and
  resume; keyboard-only primary flow, dialogs and Tab across the virtualized
  table; axe-core (no serious or critical violations); no foreign network
  requests; download fallback without `showDirectoryPicker` (unique names
  across subfolders); the no-SIMD message; the comparison view (live
  re-encoding, the batch then writes exactly the reported size, comparing
  writes nothing, file-row entry and photo switching, a ProPhoto RGB source
  displayed like its sRGB conversion, keyboard zoom/pan/split/modes, axe in
  split and difference views at all three sizes); Find your sweet spot (two
  blind rounds with keyboard flipping, answers locked until B is seen, the
  reveal and axe on it, Next photo picks the other photo and the
  calibration over both, Redo this photo replaces that photo's result,
  "Use my sweet spot" changes the stored settings and Simple offers it "on
  2 photos", the mark on a preset, Reset forgets it, axe; a photo that
  cannot be read shows the error and Try again, another photo then works;
  five photos with one exception, after which only those five can be
  chosen).

## Manual checks (not automatable)

Run `npm run dev` (or serve `dist/`) and use Chrome or Edge on a desktop.

1. **Native folder picker.** Click "Choose folder…", pick a folder of TIFF
   exports, allow "View and edit files" when asked. Expect the plan with the
   folder name; Start; JPEGs appear next to the TIFFs in the file manager. No
   `.pixelpareto-partial` files remain. The footer shows the exact commit for
   CI builds and "local build (modified)" for uncommitted or unpushed trees.
2. **Drag and drop.** Drag a folder from Finder/Explorer onto the drop zone
   (and once onto the page outside it). Expect the same plan. Dropping single
   files explains that a folder is needed.
3. **Permission prompt on Start.** Reload, open the same folder by drag and
   drop, Start: the browser asks for edit permission once; denying shows a
   notice and starts nothing.
4. **Permission revoked mid-batch.** During a large batch, revoke the site's
   file access (site settings, or the folder icon in the address bar). Expect
   "Access to the folder was lost" with "Grant access again"; granting
   resumes and the interrupted file is converted again.
5. **Second tab.** Start a long batch, open the app in a second tab and press
   Start there: expect "Another PixelPareto tab is converting".
6. **Disk full.** Convert onto a nearly full USB stick or disk image. Expect a
   pause with "The disk is full", no partial files, Resume after freeing
   space.
7. **Firefox and Safari.** Expect the "Download mode" banner. "Choose
   folder…" opens a folder dialog the browser may call "upload" (nothing
   leaves the device); each JPEG is offered as a download as it finishes
   (allow multiple downloads when asked). Equal names from different
   subfolders get the subfolder as a prefix.
8. **Rename on picker-backed folders.** Convert into a folder on a local disk
   and, if available, a network share or cloud-synced folder. Check that no
   `.pixelpareto-partial` files stay behind and that a failing `move()` falls
   back as described in "File safety" (DevTools console shows no errors).
9. **Memory.** With 100 MP files and many workers, a worker may run out of
   memory: the file fails with an explanation and the batch continues; fewer
   workers fix it.
10. **Comparison on real exports.** Open "Compare side by side…" on a folder of
   24 MP 16-bit TIFFs. Expect the JPEG and its size within a few seconds of
   a change and the metrics later; pan at 100% and 200% stays smooth; the
   tab's memory (Chrome Task Manager) drops after closing the dialog. For an
   Adobe RGB or ProPhoto export, the original looks the same with "Keep
   color space" and "Convert to sRGB".
