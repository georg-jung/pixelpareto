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
| `npm run build:wasm` | Build the WASM module (`../scripts/build-wasm.sh`) into `src/wasm/pixelpareto.wasm` (gitignored). Needed before `dev`, `build` and the browser tests |
| `npm run dev` | Vite dev server (the test hook is enabled in dev) |
| `npm run build` | Type check, then production build into `dist/` |
| `npm run typecheck` | `tsc` for app and test code |
| `npm run lint` / `npm run format` | Biome |
| `npm test` | Vitest unit tests (the WASM test is skipped if the module is not built) |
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
  capabilities.ts      WASM SIMD, workers, showDirectoryPicker detection
  batch/
    naming.ts          port of crates/pixelpareto-core/src/naming.rs
    pool.ts            bounded worker pool with backpressure
    controller.ts      scan → plan → convert state machine, stats, retry
  fs/
    types.ts           DirectoryAdapter interface, error classification
    fsa.ts             File System Access API adapter (atomic writes)
    fallback.ts        <input webkitdirectory> + downloads (Firefox, Safari)
    drop.ts            drag and drop → handle (Chromium) or file entries
  settings/            Settings model (mirrors settings.rs), presets, localStorage
  worker/
    convert.worker.ts  module worker: one WASM instance, one image at a time
    wasm.ts            wrapper around the C ABI of crates/pixelpareto-wasm
    client.ts          main-thread side of a worker
    protocol.ts        messages and the ConversionReport type
  ui/                  views (h() builder + explicit update functions), styles.css
test/
  unit/                Vitest
  e2e/                 Playwright
  support/             synthetic TIFF writer, in-memory file system, fake workers
```

### How a batch runs

1. The folder is enumerated once (snapshot); `naming.ts` plans every output
   per directory. JPEGs created during the run are never inputs.
2. The pool pulls the next file only when a worker is free. The worker
   receives the `File` (a cheap reference) and streams it straight into WASM
   memory, so each input exists in memory once; at most N inputs and N outputs
   are alive for N workers.
3. Output: `.<name>.jpg.pixelpareto-partial` is written and closed, then
   renamed with `FileSystemHandle.move()`. Without `move()` the final name is
   written directly (Chromium commits on `close()`) and removed on failure if
   this run created it. Right before writing, the target is checked again and
   never overwritten unless the plan says "replace". Stale partial files are
   removed at batch start and after cancel.
4. Revoked permission and full disks pause the batch (the file goes back to
   the queue) with an explanation; a vanished file fails only that file.
5. A WASM trap (panic, out of memory) fails the file with code `crashed`; the
   worker re-instantiates the module before its next job.

Settings are stored in `localStorage` under `pixelpareto:settings:v1` as
`{version, settings, prefs}` and validated field by field on load. Nothing
about files or folders is stored.

## Privacy guarantees in code

- A Content Security Policy in `index.html` restricts `connect-src` (and every
  other fetch directive) to `'self'`: the app cannot contact another origin.
  The browser tests additionally assert that no request leaves the origin.
- No web fonts, CDNs or analytics. The only fetches are the app's own assets
  and a `HEAD` request for `third-party-licenses.html`.

## Test hook

Browser tests cannot drive the native folder picker, so a hook lets them hand
an OPFS directory (`navigator.storage.getDirectory()`, a real
`FileSystemDirectoryHandle`) to the app:
`window.__pixelparetoTest.openDirectory(handle, { useMove? })`.

It is guarded by the build-time constant `__TEST_HOOKS__`, which is true only
for `vite --mode test` and the dev server. In production builds the guarded
block is removed by dead-code elimination (`grep __pixelparetoTest dist/assets/*.js`
finds nothing). Even if it were present it would grant nothing: it only
accepts handles that page script already holds.

## What is automated

- Unit (Vitest): naming against `testdata/naming-cases.json`; settings
  validation, persistence and migration; presets and "Custom"; pool
  scheduling with fake workers (bounded concurrency, pause, resume, cancel,
  resize, retry); controller (permission loss, disk full, vanished inputs,
  appearing outputs, cancel cleanup); the FSA adapter against an in-memory
  file system (partial + rename, direct writes, failures, stale partials);
  the real WASM module through the worker wrapper.
- Browser (Playwright, Chromium at 1440×900, layout/a11y/keyboard also at
  1024×768 and 390×844): startup with real WASM; real conversions through
  workers into OPFS (names, collisions, existing files, valid JPEGs decoded by
  `createImageBitmap`, sources byte-identical); re-runs skip finished files;
  keep-both and replace; invalid files fail while others succeed, retry;
  cancel leaves no partial files and continuing finishes the rest; the
  no-`move()` write path; subfolders; quality measurement; target-SSIMULACRA2
  mode; settings persistence, corrupt storage, reset; presets; settings lock,
  pause and resume; keyboard-only primary flow and dialogs; axe-core (no
  serious or critical violations); no foreign network requests; download
  fallback without `showDirectoryPicker`; the no-SIMD message.

## Manual checks (not automatable)

Run `npm run dev` (or serve `dist/`) and use Chrome or Edge on a desktop.

1. **Native folder picker.** Click "Choose folder…", pick a folder of TIFF
   exports, allow "View and edit files" when asked. Expect the plan with the
   folder name; Start; JPEGs appear next to the TIFFs in the file manager. No
   `.pixelpareto-partial` files remain.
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
5. **Disk full.** Convert onto a nearly full USB stick or disk image. Expect a
   pause with "The disk is full", no partial files, Resume after freeing
   space.
6. **Firefox and Safari.** Expect the "Download mode" banner. "Choose
   folder…" opens a folder upload dialog; each JPEG downloads as it finishes
   (allow multiple downloads when asked).
7. **Memory.** With 100 MP files and many workers, a worker may run out of
   memory: the file fails with an explanation and the batch continues; fewer
   workers fix it.
