/**
 * Application shell: state (settings, preferences, the batch), layout and
 * wiring between the views, the controller and the file system.
 */

import { BatchController } from '../batch/controller';
import { autoWorkerCap, memoryBudget } from '../batch/memory';
import type { Capabilities } from '../capabilities';
import { fallbackFromDrop, readDrop } from '../fs/drop';
import { FallbackAdapter, fromFileList } from '../fs/fallback';
import { type DirHandleLike, FsaAdapter, type FsaAdapterOptions } from '../fs/fsa';
import type { DirectoryAdapter } from '../fs/types';
import { registerPwa } from '../pwa';
import {
  chromaLabel,
  defaultPrefs,
  defaultSettings,
  type Editor,
  effectiveChroma,
  type Prefs,
  type Settings,
} from '../settings/model';
import { applyStop, DETAIL_STOPS, presetName, simpleSweetSpot } from '../settings/presets';
import * as store from '../settings/store';
import { WorkerClient } from '../worker/client';
import type { WasmInfo } from '../worker/protocol';
import { batchView } from './batch-view';
import { applyCompare } from './compare-session';
import type { ComparePhoto } from './compare-stage';
import { openCompare } from './compare-view';
import { openDialog } from './dialog';
import { h, nextId } from './dom';
import { openExportGuide } from './export-guide';
import { diagnosticsReport, feedbackUrl, osFamily, siteUrl } from './feedback';
import { openDiagnostics, siteLink } from './feedback-view';
import { fileTable } from './file-table';
import { footer } from './footer';
import * as fmt from './format';
import { logoMark } from './logo';
import { existingJpegsPlace } from './settings-levels';
import { settingsPanel } from './settings-panel';
import { openSweetSpot } from './sweet-spot-view';

export interface App {
  controller: BatchController;
  openAdapter(adapter: DirectoryAdapter): Promise<void>;
  openDirectoryHandle(handle: DirHandleLike, options?: FsaAdapterOptions): Promise<void>;
  getSettings(): Settings;
  getPrefs(): Prefs;
}

export function startApp(root: HTMLElement, caps: Capabilities): App {
  let { settings, prefs } = store.load();
  const autoWorkers = autoWorkerCap(caps.hardwareConcurrency);
  // The worker count caps concurrency; the memory budget decides per file
  // how many of those slots can run at once (see batch/pool.ts).
  const poolSize = () => (prefs.workers === 'auto' ? autoWorkers : prefs.workers);
  // No engine without these (banner below); the probe at the end can fail too.
  const unsupported = !caps.wasm || !caps.simd || !caps.workers;
  let engineFailed = unsupported;

  const controller = new BatchController({
    createWorker: () => WorkerClient.spawn(),
    poolSize,
    // Phones and tablets rarely say how much memory they have, and have little.
    budgetBytes: memoryBudget(caps.deviceMemory, caps.mobile),
  });

  const persist = () => store.save({ settings, prefs });
  /** The feedback form, prefilled for the current level; the diagnostics dialog (footer and summary). */
  const feedback = () => feedbackUrl(prefs.level, navigator.userAgent);
  const showDiagnostics = () => openDiagnostics(diagnostics());
  /** Which export guide the landing page and the header button show. */
  const setEditor = (editor: Editor) => {
    prefs = { ...prefs, editor };
    persist();
    schedule(true);
  };

  // ------------------------------------------------------------ folder input
  let fallbackInput: HTMLInputElement | null = null;
  if (!caps.directoryPicker) {
    fallbackInput = h('input', {
      type: 'file',
      multiple: true,
      webkitdirectory: true,
      class: 'sr-only',
      tabindex: '-1',
      'aria-hidden': 'true',
      id: 'folder-input',
    });
    fallbackInput.addEventListener('change', () => {
      const files = fallbackInput?.files;
      if (!files || files.length === 0) return;
      const { rootName, files: rel } = fromFileList(files);
      void openAdapter(new FallbackAdapter(rootName, rel));
      if (fallbackInput) fallbackInput.value = '';
    });
  }

  async function openAdapter(adapter: DirectoryAdapter): Promise<void> {
    if (controller.isBusy) return;
    openGen += 1;
    await controller.open(adapter, prefs);
  }
  /** Bumped by every folder selection; slower earlier selections are dropped. */
  let openGen = 0;

  async function openDirectoryHandle(handle: DirHandleLike, options?: FsaAdapterOptions): Promise<void> {
    await openAdapter(new FsaAdapter(handle, options));
  }

  function chooseFolder(): void {
    if (controller.isBusy) return;
    if (caps.directoryPicker) {
      const picker = (
        window as unknown as {
          showDirectoryPicker: (o: { mode: string; id?: string }) => Promise<DirHandleLike>;
        }
      ).showDirectoryPicker;
      picker({ mode: 'readwrite', id: 'pixelpareto' }).then(
        (handle) => openDirectoryHandle(handle),
        (e: unknown) => {
          if ((e as { name?: string })?.name === 'AbortError') return;
          controller.setNotice(`The folder could not be opened: ${String((e as Error)?.message ?? e)}`);
        },
      );
    } else {
      fallbackInput?.click();
    }
  }

  /** The single drop handler (drop zone and window). Called synchronously from the event. */
  function handleDrop(dt: DataTransfer): void {
    if (controller.isBusy) return;
    const gen = ++openGen;
    readDrop(dt, caps.dropHandles && caps.directoryPicker).then(
      async (r) => {
        if (gen !== openGen || controller.isBusy) return;
        if (r.kind === 'directory') await openDirectoryHandle(r.handle);
        else if (r.kind === 'files') await openAdapter(fallbackFromDrop(r));
        else controller.setNotice(r.reason);
      },
      (e: unknown) => {
        if (gen !== openGen) return;
        controller.setNotice(`The dropped folder could not be opened: ${String((e as Error)?.message ?? e)}`);
      },
    );
  }

  function start(): void {
    if (engineFailed) {
      controller.setNotice(
        unsupported
          ? 'This browser cannot run PixelPareto, so nothing can be converted.'
          : 'The encoder could not be started, so nothing can be converted. Reload the page to try again.',
      );
      return;
    }
    if (needsReplaceConfirmation()) {
      confirmReplace();
      return;
    }
    if (controller.start(settings, prefs)) return;
    if (controller.phase === 'ready' && !controller.planMatches(prefs)) {
      void controller.rescan(prefs).then(() => {
        controller.setNotice(
          'The options changed since this plan was made. The plan was updated; review it and press Start.',
        );
      });
    }
  }

  /**
   * Replace restored from storage (not chosen in the panel during this page
   * session) is confirmed once before it overwrites JPEGs in place.
   */
  let replaceConfirmed = false;
  function needsReplaceConfirmation(): boolean {
    return (
      !replaceConfirmed &&
      prefs.existingPolicy === 'replace' &&
      controller.phase === 'ready' &&
      controller.planMatches(prefs) &&
      !!controller.adapter?.writesInPlace &&
      (controller.summary?.replacing ?? 0) > 0
    );
  }

  function confirmReplace(): void {
    const n = controller.summary?.replacing ?? 0;
    const describedBy = nextId('replace-what');
    // The confirmation is for this plan only: another folder or a rescan
    // (a drop that was still loading, changed options) needs its own.
    const planId = controller.planId;
    const cancel = h('button', { type: 'button', class: 'btn btn-quiet' }, 'Cancel');
    const confirm = h(
      'button',
      { type: 'button', class: 'btn btn-primary btn-danger', disabled: true },
      'Replace and start',
    );
    const dlg = openDialog({
      title: 'Replace existing JPEGs?',
      body: [
        h('p', { id: describedBy }, `${fmt.plural(n, 'existing JPEG')} will be overwritten.`),
        h(
          'p',
          null,
          `Replace is a saved setting from an earlier visit. To keep them, cancel and choose Skip or Keep both ${existingJpegsPlace(prefs.level)}.`,
        ),
      ],
      actions: [cancel, confirm],
      describedBy,
    });
    // A short delay so a habitual double click or Enter cannot confirm.
    const timer = setTimeout(() => {
      confirm.disabled = false;
    }, 1500);
    dlg.addEventListener('close', () => clearTimeout(timer));
    cancel.addEventListener('click', () => dlg.close());
    confirm.addEventListener('click', () => {
      dlg.close();
      if (controller.planId !== planId) return;
      replaceConfirmed = true;
      start();
    });
  }

  function checkAgain(): void {
    void controller.rescan(prefs);
  }

  function settingsSummary(): string {
    // As Simple shows it: the remembered sweet spot instead of Custom where Simple selects it.
    const name = simpleSweetSpot(settings, prefs.sweetSpot)?.selected ? 'Your sweet spot' : presetName(settings);
    const chroma =
      settings.chroma === 'auto' ? `${chromaLabel(effectiveChroma(settings))} (auto)` : chromaLabel(settings.chroma);
    const t = settings.targetSsimulacra2;
    const q = t === null ? `Q${settings.quality}` : `target SSIMULACRA2 ${t} (from Q${settings.quality})`;
    const measuring = t === null && settings.measure === 'full' ? ' · measuring' : '';
    return `${name} · ${q} · ${chroma} · ${settings.effort} effort${measuring}`;
  }

  /** Why the comparisons cannot start now (shown under their entry), or null. */
  function compareBlocked(): string | null {
    if (unsupported) return 'This browser cannot run PixelPareto.';
    if (engineFailed) return 'The encoder could not be started.';
    if (controller.isBusy) return 'Not available while a batch runs.';
    // Not while re-planning: the items may belong to the previous plan.
    if (controller.phase === 'scanning') return 'Reading the folder…';
    if (!controller.adapter) return 'Open a folder to compare on your own photos.';
    if (controller.items.length === 0) return 'No photos to compare in this folder.';
    return null;
  }
  const canCompare = () => compareBlocked() === null;

  /** The planned photos for the comparison views, starting at item `id`; null when unavailable. */
  function comparePhotos(id?: number): { photos: ComparePhoto[]; start: number } | null {
    const adapter = controller.adapter;
    if (!canCompare() || !adapter) return null;
    const items = controller.items;
    return {
      photos: items.map((i) => ({
        label: i.dir.length ? `${i.dir.join('/')}/${i.input}` : i.input,
        file: () => adapter.getFile(i.dir, i.input),
      })),
      start: Math.max(
        0,
        items.findIndex((i) => i.id === id),
      ),
    };
  }

  /** The comparison view for the planned photos, starting at item `id`. */
  function compare(id?: number): void {
    const p = comparePhotos(id);
    if (!p) return;
    openCompare({
      ...p,
      settings,
      apply(choices) {
        settings = applyCompare(settings, choices);
        persist();
        panel.sync();
        schedule(true);
        controller.setNotice(`Settings from the comparison applied: ${settingsSummary()}.`);
      },
    });
  }

  /** "Find your sweet spot" on the planned photos. */
  function sweetSpot(): void {
    const p = comparePhotos();
    if (!p) return;
    openSweetSpot({
      photos: p.photos,
      // Only a ready plan's count is the batch's (not one being replaced).
      toConvert: controller.phase === 'ready' ? (controller.summary?.toConvert ?? 0) : 0,
      settings,
      remember(stop, photos) {
        // Only the stop's quality and how many photos it rests on are stored (no file or folder names).
        const quality = DETAIL_STOPS[stop]?.quality ?? null;
        prefs = { ...prefs, sweetSpot: quality, sweetSpotPhotos: quality === null ? null : photos };
        persist();
        panel.sync();
        schedule(true); // the plan's settings line may now name it
      },
      use(stop) {
        settings = applyStop(settings, stop);
        persist();
        panel.sync();
        schedule(true);
        controller.setNotice(`Settings from Find your sweet spot applied: ${settingsSummary()}.`);
      },
    });
  }

  // ------------------------------------------------------------ views
  const panel = settingsPanel({
    get: () => ({ settings, prefs }),
    setSettings(s) {
      settings = s;
      persist();
      panel.sync();
      schedule(true);
    },
    setPrefs(p) {
      const rescan = p.existingPolicy !== prefs.existingPolicy || p.recursive !== prefs.recursive;
      const resize = p.workers !== prefs.workers;
      const relevel = p.level !== prefs.level;
      if (p.existingPolicy === 'replace' && prefs.existingPolicy !== 'replace') replaceConfirmed = true;
      prefs = p;
      persist();
      panel.sync();
      if (relevel) schedule(true);
      if (resize) controller.resizePool();
      // A plan in view (or being made) must always match the options shown.
      if (rescan && (controller.phase === 'ready' || controller.phase === 'scanning')) {
        void controller.rescan(prefs);
      }
    },
    reset() {
      // The level, the editor and a dismissed invitation are view choices,
      // not settings: they stay. The sweet spot is forgotten.
      settings = defaultSettings();
      prefs = {
        ...defaultPrefs(),
        level: prefs.level,
        editor: prefs.editor,
        inviteDismissed: prefs.inviteDismissed,
        desktopNoteDismissed: prefs.desktopNoteDismissed,
      };
      persist();
      panel.sync();
      if (controller.phase === 'ready' || controller.phase === 'scanning') void controller.rescan(prefs);
      schedule(true);
    },
    autoWorkers,
    downloads: !caps.directoryPicker,
    compare: () => compare(),
    sweetSpot: () => sweetSpot(),
  });
  panel.setCompareBlocked(compareBlocked());

  const batch = batchView({
    ctrl: controller,
    caps,
    unsupported,
    chooseFolder,
    handleDrop,
    start,
    checkAgain,
    continueRun: () => controller.continueRun(),
    settingsSummary,
    level: () => prefs.level,
    editor: () => prefs.editor,
    setEditor,
    fallbackInput,
    invite: {
      // Until "No thanks" or a remembered sweet spot; the plan view shows it only while ready.
      show: () => !prefs.inviteDismissed && prefs.sweetSpot === null && !engineFailed,
      open: () => sweetSpot(),
      dismiss() {
        prefs = { ...prefs, inviteDismissed: true };
        persist();
      },
    },
    desktopNote: {
      // A Mac app: only Mac users are asked, and only where the site can tell more.
      show: () =>
        !prefs.desktopNoteDismissed &&
        siteUrl('/desktop/') !== null &&
        osFamily(navigator.userAgent, caps.mobile) === 'macOS',
      dismiss() {
        prefs = { ...prefs, desktopNoteDismissed: true };
        persist();
      },
    },
    feedbackUrl: feedback,
    showDiagnostics,
  });
  const table = fileTable(controller, { compare });

  const engine = unsupported
    ? h('span', { class: 'engine', 'data-state': 'failed' }, 'engine unavailable')
    : h('span', { class: 'engine', 'data-state': 'loading' }, 'engine loading…');
  /** The engine probe's result, for the diagnostics report. */
  let engineInfo: WasmInfo | 'failed' | null = null;
  const diagnostics = () =>
    diagnosticsReport({
      userAgent: navigator.userAgent,
      caps,
      engine: engineInfo,
      settings,
      prefs,
      phase: controller.phase,
      summary: controller.summary,
      items: controller.items,
      stats: controller.stats(),
    });
  const guideBtn = h(
    'button',
    { type: 'button', class: 'btn btn-quiet btn-small', 'aria-haspopup': 'dialog' },
    'Export guide',
  );
  guideBtn.addEventListener('click', () => openExportGuide(prefs.editor, prefs.level, setEditor));

  const banners = h('div', { class: 'banners' });
  // The site's blind comparison works where the app cannot (absent in builds without a site).
  const compareLink = (text: string) => siteLink('/compare/', text);
  if (unsupported) {
    banners.append(
      h(
        'div',
        { class: 'banner banner-error', role: 'alert' },
        h(
          'p',
          null,
          h('strong', null, 'This browser cannot run PixelPareto. '),
          !caps.wasm || !caps.workers
            ? 'It lacks WebAssembly or Web Workers.'
            : 'It lacks WebAssembly SIMD, which the encoder needs.',
        ),
        h(
          'p',
          null,
          'Use a current desktop browser: Chrome or Edge write the JPEGs straight into your folder; Firefox and Safari (16.4+) download them one by one. ',
          compareLink('Meanwhile, test your eyes in the blind comparison →'),
        ),
      ),
    );
  } else if (caps.mobile) {
    // Not an error: the app may work, but it is not made for this device.
    banners.append(
      h(
        'div',
        { class: 'banner', role: 'note' },
        h(
          'p',
          null,
          h('strong', null, 'PixelPareto is made for a computer. '),
          'It converts folders of full-resolution TIFF exports from your photo editor. Phones and tablets cannot choose such folders or write next to them, and may run out of memory. Open this page on a desktop computer, ideally in Chrome or Edge.',
        ),
        (() => {
          const link = compareLink('On this device: can you see the difference? Try the blind comparison →');
          return link && h('p', null, link);
        })(),
      ),
    );
  } else if (!caps.directoryPicker) {
    banners.append(
      h(
        'div',
        { class: 'banner', role: 'note' },
        h('strong', null, 'Download mode. '),
        'This browser cannot write into folders, so JPEGs are offered for download one by one. Your browser decides where to save them and may ask you to allow multiple downloads. It may call choosing a folder an "upload". Nothing leaves this device. To write JPEGs directly next to the originals, use Chrome or Edge on a desktop computer.',
      ),
    );
  }

  const main = h('main', { class: 'main', id: 'main', tabindex: '-1' }, batch.el, table.el);
  const header = h(
    'header',
    { class: 'topbar' },
    h(
      'div',
      { class: 'brand' },
      logoMark(30),
      h('span', { class: 'brand-name' }, 'PixelPareto'),
      h('span', { class: 'brand-tag' }, 'TIFF & PNG → perceptually optimized JPEG'),
    ),
    h('div', { class: 'topbar-actions' }, guideBtn),
  );
  const foot = footer({ engine, feedbackUrl: feedback, showDiagnostics });
  root.replaceChildren(
    h('a', { class: 'skip', href: '#main' }, 'Skip to content'),
    header,
    banners,
    h('div', { class: 'layout' }, main, panel.el),
    foot,
    ...(fallbackInput ? [fallbackInput] : []),
  );
  void registerPwa(controller, banners, foot);
  panel.sync();
  stickWhenFits(panel.el, main, 16);

  // ------------------------------------------------------------ render loop
  let scheduled = false;
  function schedule(force = false): void {
    if (force) forced = true;
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(frame);
  }
  let forced = false;
  let lastVersion = -1;
  function frame(): void {
    scheduled = false;
    if (controller.version === lastVersion && !forced) return;
    forced = false;
    lastVersion = controller.version;
    batch.render();
    table.render();
    const busy = controller.isBusy;
    panel.setLocked(busy);
    panel.setCompareBlocked(compareBlocked());
    table.el.dataset.level = prefs.level;
    table.el.hidden = controller.items.length === 0;
    document.body.dataset.phase = controller.phase;
  }
  controller.subscribe(() => schedule());
  // ETA and throughput move even without events.
  setInterval(() => {
    if (controller.phase === 'running') schedule(true);
  }, 1000);
  schedule(true);

  // Warn before leaving mid-batch.
  window.addEventListener('beforeunload', (e) => {
    if (controller.phase === 'running' || controller.phase === 'paused') {
      e.preventDefault();
    }
  });
  window.addEventListener('pagehide', () => controller.dispose());
  // Don't let a folder dropped outside the zone navigate away.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    // Not behind an open dialog: a confirmation would act on another folder.
    if (document.querySelector('dialog[open]')) return;
    if (
      e.dataTransfer &&
      (controller.phase === 'empty' ||
        controller.phase === 'ready' ||
        controller.phase === 'finished' ||
        controller.phase === 'cancelled')
    ) {
      handleDrop(e.dataTransfer);
    }
  });

  // ------------------------------------------------------------ engine probe
  if (caps.wasm && caps.simd && caps.workers) {
    const probe = WorkerClient.spawn();
    probe.ready.then(
      (info) => {
        engineInfo = info;
        engine.textContent = `${info.encoder}${info.relaxedSimd ? ' · relaxed SIMD' : info.simd128 ? ' · SIMD' : ''}`;
        engine.dataset.state = 'ready';
        document.body.dataset.engine = 'ready';
        probe.terminate();
      },
      (e: unknown) => {
        engineFailed = true;
        engineInfo = 'failed';
        // The comparison entries' reason and the invitation follow.
        schedule(true);
        engine.textContent = 'engine failed';
        engine.dataset.state = 'failed';
        document.body.dataset.engine = 'failed';
        banners.append(
          h(
            'div',
            { class: 'banner banner-error', role: 'alert' },
            h('strong', null, 'The encoder could not be started. '),
            String((e as Error)?.message ?? e),
          ),
        );
        probe.terminate();
      },
    );
  }

  return {
    controller,
    openAdapter,
    openDirectoryHandle,
    getSettings: () => settings,
    getPrefs: () => prefs,
  };
}

/**
 * One page scroll: the sidebar is sticky (top `margin`, styles.css) only
 * while it fits the viewport with that margin above and below; a taller one
 * scrolls with the page instead of scrolling on its own (docs/ux.md).
 */
function stickWhenFits(el: HTMLElement, mainColumn: HTMLElement, margin: number): void {
  let height = el.offsetHeight;
  const update = () => {
    const before = height;
    height = el.offsetHeight;
    const fits = height <= window.innerHeight - 2 * margin;
    if (fits === el.classList.contains('is-sticky')) return;
    const stuck = getComputedStyle(el).position === 'sticky';
    el.classList.toggle('is-sticky', fits);
    if (fits || !stuck) return;
    // Coming loose puts the sidebar back in the page flow: keep it where it was on
    // screen before it grew, so the control just used stays put (focused or not:
    // Safari, Firefox). Stuck, it was at most `margin` from the top and could move
    // down only as far as the main column (its grid row) reached below it.
    const flowTop = el.getBoundingClientRect().top;
    const room = Math.max(0, mainColumn.offsetHeight - before);
    window.scrollBy(0, flowTop - Math.min(Math.max(flowTop, margin), flowTop + room));
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(update).observe(el);
  window.addEventListener('resize', update);
  update();
}
