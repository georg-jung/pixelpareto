/**
 * Comparison view: one photo, original vs. JPEG at the settings being tried.
 *
 * A modal dialog with a stage (synchronized pan and zoom; split, original,
 * JPEG or amplified difference), encoder controls and the measured result.
 * Pixels come from compare.worker.ts as a downscaled overview of the whole
 * image plus 1:1 crops of what is visible at 100%/200%, so memory depends
 * on the screen, not on the image. "Apply to batch" hands the chosen
 * settings to the settings panel. Nothing is ever written to the folder.
 */

import {
  CHROMA_VALUES,
  type Chroma,
  type ColorHandling,
  chromaLabel,
  clampQuality,
  clampTarget,
  DEFAULT_TARGET,
  type Effort,
  effectiveChroma,
  MAX_TARGET,
  MIN_TARGET,
  type Progressive,
  type Settings,
} from '../settings/model';
import { detectPreset, PRESETS } from '../settings/presets';
import { type CompareBackend, CompareClient } from '../worker/compare-client';
import { RENDER_LAYERS, type RenderLayer, type RenderRequest } from '../worker/protocol';
import {
  centered,
  clampView,
  contains,
  cropRect,
  cssScale,
  imageOrigin,
  overviewSize,
  pan,
  type Rect,
  type Size,
  stepZoom,
  type View,
  type Viewport,
  visibleRect,
  type Zoom,
  zoomLabel,
  zoomTo,
} from './compare-geometry';
import { applyCompare, CompareSession, type CompareSettings, pickCompare, type SessionState } from './compare-session';
import { helpButton, openDialog } from './dialog';
import { h, nextId, setAttr, setText } from './dom';
import * as fmt from './format';

export interface ComparePhoto {
  /** Shown in the photo list (path relative to the folder). */
  label: string;
  /** Reads the source file (never writes). */
  file(): Promise<File>;
}

export interface CompareDeps {
  photos: ComparePhoto[];
  /** Index of the photo to open first. */
  start: number;
  /** The settings panel's settings: the starting point, and what is not changed here. */
  settings: Settings;
  /** "Apply to batch": put these choices into the settings panel. */
  apply(choices: CompareSettings): void;
  /** Tests inject a fake. */
  backend?: () => CompareBackend;
}

type ViewMode = 'split' | 'source' | 'jpeg' | 'difference';
const MODES: { value: ViewMode; label: string; key: string }[] = [
  { value: 'split', label: 'Split', key: 's' },
  { value: 'source', label: 'Original', key: 'o' },
  { value: 'jpeg', label: 'JPEG', key: 'j' },
  { value: 'difference', label: 'Difference', key: 'd' },
];
const GAINS = [4, 8, 16, 32] as const;
const DETAIL_DELAY_MS = 60;

interface LayerEl {
  el: HTMLElement;
  ov: HTMLCanvasElement;
  det: HTMLCanvasElement;
  /** What the canvases show ("" = nothing). */
  ovKey: string;
  detKey: string;
  detRect: Rect | null;
  /** What is being requested. */
  ovWant: string;
  detWant: { key: string; rect: Rect } | null;
}

function draw(canvas: HTMLCanvasElement, pixels: ArrayBuffer, w: number, h: number): void {
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), w, h), 0, 0);
}

function clearCanvas(c: HTMLCanvasElement): void {
  c.width = 0;
  c.height = 0;
}

function encodedLabel(s: Settings | null, report: SessionState['report']): string {
  if (!s || !report) return '';
  const e = report.output.encode;
  const chroma = e.chroma ? chromaLabel(e.chroma) : 'gray';
  const q = report.target
    ? `Q${fmt.fixed(report.target.chosenQuality, 1)} (target ${report.target.target})`
    : `Q${e.quality}`;
  return `${q} · ${chroma} · ${e.progressive} · ${e.effort}${s.color === 'convertToSrgb' ? ' · sRGB' : ''}`;
}

export function openCompare(deps: CompareDeps): HTMLDialogElement {
  let choices: CompareSettings = pickCompare(deps.settings);
  const encoderSettings = () => applyCompare(deps.settings, choices);
  let photo = Math.max(0, Math.min(deps.photos.length - 1, deps.start));
  let mode: ViewMode = 'split';
  let gain: (typeof GAINS)[number] = 8;
  let split = 0.5;
  let img: Size | null = null;
  let view: View = { zoom: 'fit', cx: 0, cy: 0 };
  let vp: Viewport = { w: 1, h: 1, dpr: 1 };
  let state: SessionState | null = null;
  let detailTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  // ------------------------------------------------------------ stage
  const layers = {} as Record<RenderLayer, LayerEl>;
  for (const layer of ['source', 'jpeg', 'difference'] as const) {
    const ov = h('canvas', { class: 'cmp-ov', 'aria-hidden': 'true' });
    const det = h('canvas', { class: 'cmp-det', 'aria-hidden': 'true' });
    layers[layer] = {
      el: h('div', { class: 'cmp-layer', dataset: { layer } }, ov, det),
      ov,
      det,
      ovKey: '',
      detKey: '',
      detRect: null,
      ovWant: '',
      detWant: null,
    };
  }
  const hintId = nextId('cmp-hint');
  const splitHandle = h('div', {
    class: 'cmp-split',
    role: 'slider',
    tabindex: '0',
    'aria-label': 'Split between original and JPEG',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-orientation': 'horizontal',
  });
  const labelLeft = h('span', { class: 'cmp-tag cmp-tag-left', 'aria-hidden': 'true' });
  const labelRight = h('span', { class: 'cmp-tag cmp-tag-right', 'aria-hidden': 'true' });
  const busy = h('div', { class: 'cmp-busy', 'aria-hidden': 'true' }, h('span', { class: 'cmp-busy-bar' }));
  const stage = h(
    'div',
    {
      class: 'cmp-stage',
      tabindex: '0',
      role: 'group',
      'aria-roledescription': 'image comparison',
      'aria-label': 'Original and JPEG',
      'aria-describedby': hintId,
    },
    layers.source.el,
    layers.jpeg.el,
    layers.difference.el,
    splitHandle,
    labelLeft,
    labelRight,
    busy,
  );
  const hint = h(
    'p',
    { class: 'cmp-hint', id: hintId },
    'Drag or arrow keys: pan · F, 1, 2: fit, 100%, 200% · S, O, J, D: split, original, JPEG, difference · double-click: 100% at that point',
  );
  const announce = h('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });

  // ------------------------------------------------------------ toolbar
  function radioGroup<T extends string | number>(
    legend: string,
    options: { value: T; label: string }[],
    get: () => T,
    set: (v: T) => void,
  ): { el: HTMLFieldSetElement; sync(): void } {
    const name = nextId('cmp-rg');
    const inputs = options.map((o) => {
      const input = h('input', { type: 'radio', name, value: String(o.value), class: 'sr-only' });
      input.addEventListener('change', () => {
        if (input.checked) set(o.value);
      });
      return { o, input };
    });
    const el = h(
      'fieldset',
      { class: 'cmp-group' },
      h('legend', { class: 'cmp-legend' }, legend),
      h(
        'div',
        { class: 'seg', style: `--cols:${options.length}` },
        ...inputs.map(({ o, input }) =>
          h('label', { class: 'seg-opt' }, input, h('span', { class: 'seg-face' }, o.label)),
        ),
      ),
    );
    return {
      el,
      sync() {
        const v = get();
        for (const { o, input } of inputs) input.checked = o.value === v;
      },
    };
  }

  const modeGroup = radioGroup(
    'View',
    MODES,
    () => mode,
    (v) => setMode(v),
  );
  const zoomGroup = radioGroup<string>(
    'Zoom',
    (['fit', 1, 2] as Zoom[]).map((z) => ({ value: String(z), label: zoomLabel(z) })),
    () => String(view.zoom),
    (v) => setZoom(v === 'fit' ? 'fit' : (Number(v) as Zoom)),
  );
  const gainId = nextId('cmp-gain');
  const gainSelect = h(
    'select',
    { id: gainId, class: 'select mono' },
    ...GAINS.map((g) => h('option', { value: String(g) }, `×${g}`)),
  );
  gainSelect.value = String(gain);
  gainSelect.addEventListener('change', () => {
    gain = Number(gainSelect.value) as (typeof GAINS)[number];
    refresh();
  });
  const gainField = h(
    'div',
    { class: 'cmp-group cmp-gain' },
    h('label', { class: 'cmp-legend', for: gainId }, 'Amplify'),
    gainSelect,
  );
  const photoId = nextId('cmp-photo');
  const photoSelect = h(
    'select',
    { id: photoId, class: 'select mono cmp-photo-select' },
    ...deps.photos.map((p, i) => h('option', { value: String(i) }, p.label)),
  );
  photoSelect.value = String(photo);
  photoSelect.addEventListener('change', () => {
    photo = Number(photoSelect.value);
    void openPhoto();
  });
  const toolbar = h(
    'div',
    { class: 'cmp-toolbar' },
    h('div', { class: 'cmp-group cmp-photo' }, h('label', { class: 'cmp-legend', for: photoId }, 'Photo'), photoSelect),
    modeGroup.el,
    zoomGroup.el,
    gainField,
  );

  // ------------------------------------------------------------ controls
  const syncers: (() => void)[] = [];
  const set = (patch: Partial<CompareSettings>) => {
    choices = { ...choices, ...patch };
    syncControls();
    session.update(encoderSettings());
  };

  // Quick switches between the quality presets, to flip between them on this photo.
  const presetButtons = PRESETS.map((p) => {
    const b = h('button', { type: 'button', class: 'btn btn-small', 'aria-pressed': 'false' }, p.name);
    b.addEventListener('click', () => set({ ...p.values, targetSsimulacra2: null }));
    return { p, b };
  });
  const presetRow = h(
    'div',
    { class: 'cmp-presets', role: 'group', 'aria-label': 'Presets' },
    ...presetButtons.map(({ b }) => b),
  );
  syncers.push(() => {
    const id = detectPreset(encoderSettings());
    for (const { p, b } of presetButtons) setAttr(b, 'aria-pressed', p.id === id ? 'true' : 'false');
  });

  const targetMode = radioGroup<string>(
    'Aim for',
    [
      { value: 'quality', label: 'Quality' },
      { value: 'target', label: 'Target score' },
    ],
    () => (choices.targetSsimulacra2 === null ? 'quality' : 'target'),
    (v) => set({ targetSsimulacra2: v === 'target' ? (choices.targetSsimulacra2 ?? DEFAULT_TARGET) : null }),
  );
  syncers.push(targetMode.sync);

  function slider(
    label: string,
    min: number,
    max: number,
    step: number,
    get: () => number,
    put: (v: number) => void,
  ): { el: HTMLElement; range: HTMLInputElement } {
    const id = nextId('cmp-r');
    const range = h('input', { type: 'range', id, min, max, step, class: 'range' });
    const out = h('output', { class: 'cmp-out mono', for: id });
    range.addEventListener('input', () => put(Number(range.value)));
    syncers.push(() => {
      const v = get();
      if (range.value !== String(v)) range.value = String(v);
      range.style.setProperty('--fill', `${((v - min) / (max - min)) * 100}%`);
      setText(out, String(v));
    });
    return {
      el: h(
        'div',
        { class: 'cmp-field' },
        h('label', { class: 'cmp-legend', for: id }, label),
        h('div', { class: 'quality-row' }, range, out),
      ),
      range,
    };
  }
  const quality = slider(
    'Quality',
    1,
    100,
    1,
    () => choices.quality,
    (v) => set({ quality: clampQuality(v) }),
  );
  const target = slider(
    'Target SSIMULACRA2',
    MIN_TARGET,
    MAX_TARGET,
    0.5,
    () => choices.targetSsimulacra2 ?? DEFAULT_TARGET,
    (v) => set({ targetSsimulacra2: clampTarget(v) }),
  );
  syncers.push(() => {
    const t = choices.targetSsimulacra2 !== null;
    target.el.hidden = !t;
    setText(quality.el.querySelector('label') as HTMLElement, t ? 'Starting quality' : 'Quality');
  });

  function select<T extends string>(
    label: string,
    options: { value: T; label: string }[],
    get: () => T,
    put: (v: T) => void,
  ): HTMLElement {
    const id = nextId('cmp-s');
    const sel = h('select', { id, class: 'select' }, ...options.map((o) => h('option', { value: o.value }, o.label)));
    sel.addEventListener('change', () => put(sel.value as T));
    syncers.push(() => {
      sel.value = get();
    });
    return h('div', { class: 'cmp-field cmp-field-inline' }, h('label', { class: 'cmp-legend', for: id }, label), sel);
  }
  const chromaAuto = () => `Auto (${chromaLabel(effectiveChroma(encoderSettings()))})`;
  const chromaField = select<Chroma>(
    'Chroma',
    CHROMA_VALUES.map((c) => ({ value: c, label: c === 'auto' ? 'Auto' : chromaLabel(c) })),
    () => choices.chroma,
    (v) => set({ chroma: v }),
  );
  syncers.push(() => {
    const auto = chromaField.querySelector('option[value="auto"]');
    if (auto) setText(auto, chromaAuto());
  });
  const progressiveField = select<Progressive>(
    'Progressive',
    [
      { value: 'standard', label: 'Standard' },
      { value: 'search', label: 'Search' },
      { value: 'sequential', label: 'Off (baseline)' },
    ],
    () => choices.progressive,
    (v) => set({ progressive: v }),
  );
  const effortField = select<Effort>(
    'Effort',
    [
      { value: 'balanced', label: 'Balanced' },
      { value: 'fast', label: 'Fast' },
    ],
    () => choices.effort,
    (v) => set({ effort: v }),
  );
  const colorField = select<ColorHandling>(
    'Color',
    [
      { value: 'preserve', label: 'Keep color space' },
      { value: 'convertToSrgb', label: 'Convert to sRGB' },
    ],
    () => choices.color,
    (v) => set({ color: v }),
  );

  function syncControls(): void {
    for (const s of syncers) s();
  }

  // ------------------------------------------------------------ results
  const status = h('p', { class: 'cmp-status', role: 'status', 'aria-live': 'polite' });
  // The percentage changes every 100 ms: shown, but not announced.
  const percent = h('span', { class: 'cmp-percent mono', 'aria-hidden': 'true' });
  const errorBox = h('p', { class: 'cmp-error', role: 'alert', hidden: true });
  const warnBox = h('ul', { class: 'cmp-warn', hidden: true });
  const out = {
    size: h('dd', { class: 'mono', dataset: { result: 'size' } }),
    change: h('dd', { class: 'mono', dataset: { result: 'change' } }),
    ssim: h('dd', { class: 'mono', dataset: { result: 'ssimulacra2' } }),
    psnr: h('dd', { class: 'mono', dataset: { result: 'psnr' } }),
    encoded: h('dd', { class: 'mono', dataset: { result: 'encoded' } }),
    source: h('dd', { class: 'mono', dataset: { result: 'source' } }),
  };
  const kv = (k: string, v: HTMLElement) => h('div', { class: 'kv' }, h('dt', null, k), v);
  const results = h(
    'dl',
    { class: 'cmp-results' },
    kv('JPEG size', out.size),
    kv('vs. source', out.change),
    kv('SSIMULACRA2', out.ssim),
    kv('PSNR', out.psnr),
    kv('Encoded with', out.encoded),
    kv('Source', out.source),
  );
  const applyBtn = h('button', { type: 'button', class: 'btn btn-primary', id: 'cmp-apply' }, 'Apply to batch');
  const resetBtn = h('button', { type: 'button', class: 'btn btn-quiet btn-small' }, 'Reset to panel settings');
  applyBtn.addEventListener('click', () => {
    deps.apply(choices);
    dlg.close();
  });
  resetBtn.addEventListener('click', () => {
    choices = pickCompare(deps.settings);
    syncControls();
    session.update(encoderSettings());
  });

  const aside = h(
    'div',
    { class: 'cmp-side' },
    h(
      'div',
      { class: 'sec-head' },
      h('h3', { class: 'label' }, 'Settings to try'),
      helpButton('compare', 'Comparison'),
    ),
    presetRow,
    targetMode.el,
    quality.el,
    target.el,
    chromaField,
    progressiveField,
    effortField,
    colorField,
    h('div', { class: 'sec-head' }, h('h3', { class: 'label' }, 'Result')),
    h('div', { class: 'cmp-status-row' }, status, percent),
    errorBox,
    results,
    warnBox,
    h('div', { class: 'cmp-actions' }, applyBtn, resetBtn),
    h(
      'p',
      { class: 'cmp-note' },
      'Metadata settings come from the settings panel. This view reads the photo and writes nothing to the folder.',
    ),
  );

  const main = h('div', { class: 'cmp-main' }, toolbar, stage, hint, announce);
  const dlg = openDialog({
    title: 'Compare',
    className: 'dlg-compare',
    body: [h('div', { class: 'cmp' }, main, aside)],
  });
  dlg.dataset.state = 'opening';

  // ------------------------------------------------------------ session
  const session = new CompareSession({
    backend: deps.backend ?? (() => CompareClient.spawn()),
    settings: encoderSettings(),
    onChange: (s) => onState(s),
  });

  /** A drawing problem, kept until a drawing succeeds or the photo changes. */
  let renderError: string | null = null;
  function showError(): void {
    const message = state?.error?.message ?? renderError;
    errorBox.hidden = message === null;
    setText(errorBox, message ?? '');
  }

  /** A render failed for a reason other than being replaced. */
  function renderFailed(r: { cancelled: boolean; code: string; message: string }): void {
    if (r.cancelled || closed) return;
    renderError = `The view could not be drawn: ${r.message}`;
    showError();
    // The worker lost its image (crash): prepare it again, once per photo.
    if ((r.code === 'crashed' || r.code === 'not-open') && !retried) {
      retried = true;
      session.retry();
    }
  }
  let retried = false;
  function drew(): void {
    if (renderError === null) return;
    renderError = null;
    showError();
  }

  let loading = false;
  let lastSourceGen = 0;
  let lastJpegGen = 0;
  function onState(s: SessionState): void {
    // Late news about the previous photo while the next one is being read.
    if (loading) return;
    state = s;
    dlg.dataset.state = s.phase;
    const encoding = s.phase === 'encoding' || s.phase === 'opening';
    busy.hidden = !encoding;
    busy.style.setProperty('--p', String(s.progress));
    stage.setAttribute('aria-busy', encoding ? 'true' : 'false');
    if (s.phase === 'opening') setText(status, 'Opening the photo…');
    else if (s.phase === 'encoding') setText(status, 'Encoding…');
    else if (s.phase === 'measuring') setText(status, 'Measuring SSIMULACRA2 and PSNR…');
    else if (s.phase === 'ready' && s.report) {
      const m = s.report.metrics;
      setText(
        status,
        `JPEG ${fmt.bytes(s.report.output.bytes)}${m ? `, SSIMULACRA2 ${fmt.fixed(m.ssimulacra2, 1)}` : ''}.`,
      );
    } else setText(status, '');
    setText(percent, s.phase === 'encoding' ? `${Math.round(s.progress * 100)}%` : '');
    showError();

    const r = s.report;
    setText(out.size, r ? fmt.bytes(r.output.bytes) : '—');
    setText(out.change, r ? fmt.reduction(r.input.bytes, r.output.bytes) : '—');
    const pending = s.phase === 'measuring' || s.phase === 'encoding' ? 'measuring…' : '—';
    setText(out.ssim, r?.metrics ? fmt.fixed(r.metrics.ssimulacra2, 2) : pending);
    setText(out.psnr, r?.metrics ? (r.metrics.psnr === null ? '∞' : `${fmt.fixed(r.metrics.psnr, 2)} dB`) : pending);
    setText(out.encoded, encodedLabel(s.encodedSettings, r) || '—');
    const info = s.info;
    setText(
      out.source,
      info
        ? `${info.width} × ${info.height} · ${info.bitsPerSample}-bit${r ? ` · ${r.color.source}` : ''}${info.displayConverted ? ' · shown converted to sRGB' : ''}`
        : '—',
    );
    dlg.dataset.bytes = r ? String(r.output.bytes) : '';
    const warnings = [...new Set([...(info?.warnings ?? []), ...(r?.warnings ?? [])])];
    const warnKey = warnings.join('\n');
    if (warnBox.dataset.key !== warnKey) {
      warnBox.dataset.key = warnKey;
      warnBox.replaceChildren(...warnings.map((w) => h('li', null, w)));
      warnBox.hidden = warnings.length === 0;
    }

    if (info && (img === null || img.w !== info.width || img.h !== info.height)) {
      img = { w: info.width, h: info.height };
      measure();
      view = clampView(centered(img), img, vp);
      zoomGroup.sync();
    }
    if (s.sourceGeneration !== lastSourceGen || s.jpegGeneration !== lastJpegGen) {
      lastSourceGen = s.sourceGeneration;
      lastJpegGen = s.jpegGeneration;
      refresh();
    }
  }

  let photoToken = 0;
  async function openPhoto(): Promise<void> {
    const p = deps.photos[photo];
    if (!p) return;
    const token = ++photoToken;
    // Forget the previous photo first, so nothing re-encodes it under this name.
    session.clear();
    img = null;
    for (const l of Object.values(layers)) forget(l, true);
    setAttr(stage, 'aria-label', `Original and JPEG of ${p.label}`);
    let file: File;
    retried = false;
    renderError = null;
    loading = true;
    try {
      file = await p.file();
    } catch (e) {
      if (token !== photoToken) return;
      loading = false;
      onState({
        ...session.state,
        phase: 'error',
        error: { code: 'read-failed', message: `The photo could not be read: ${String((e as Error)?.message ?? e)}` },
      });
      return;
    }
    if (token !== photoToken || closed) return;
    loading = false;
    await session.open(file);
  }

  // ------------------------------------------------------------ rendering
  function visibleLayers(): RenderLayer[] {
    switch (mode) {
      case 'split':
        return ['source', 'jpeg'];
      case 'source':
        return ['source'];
      case 'jpeg':
        return ['jpeg'];
      case 'difference':
        return ['difference'];
    }
  }

  /** What a layer should show now; null when there is nothing to show yet. */
  function keyFor(layer: RenderLayer): string | null {
    if (!state || !img) return null;
    if (layer === 'source') return `s${state.sourceGeneration}`;
    if (!state.jpegReady || !state.report) return null;
    return layer === 'jpeg' ? `j${state.jpegGeneration}` : `d${state.jpegGeneration}x${gain}`;
  }

  function measure(): void {
    vp = { w: Math.max(1, stage.clientWidth), h: Math.max(1, stage.clientHeight), dpr: window.devicePixelRatio || 1 };
  }

  function place(c: HTMLCanvasElement, r: Rect, o: { x: number; y: number }, s: number): void {
    c.style.transform = `translate(${o.x + r.x * s}px, ${o.y + r.y * s}px)`;
    c.style.width = `${r.w * s}px`;
    c.style.height = `${r.h * s}px`;
  }

  /** Position everything for the current view (synchronous, cheap). */
  function layout(): void {
    const shown = new Set(visibleLayers());
    for (const [name, l] of Object.entries(layers) as [RenderLayer, LayerEl][]) {
      l.el.hidden = !shown.has(name);
    }
    stage.dataset.mode = mode;
    stage.dataset.zoom = String(view.zoom);
    splitHandle.hidden = mode !== 'split';
    gainField.hidden = mode !== 'difference';
    const tags: Record<ViewMode, [string, string]> = {
      split: ['Original', 'JPEG'],
      source: ['Original', ''],
      jpeg: ['JPEG', ''],
      difference: [`Difference ×${gain}`, ''],
    };
    setText(labelLeft, tags[mode][0]);
    setText(labelRight, tags[mode][1]);
    labelRight.hidden = !tags[mode][1];
    const x = Math.round(split * vp.w);
    layers.jpeg.el.style.clipPath = mode === 'split' ? `inset(0 0 0 ${x}px)` : '';
    splitHandle.style.transform = `translateX(${x}px)`;
    const pct = Math.round(split * 100);
    setAttr(splitHandle, 'aria-valuenow', String(pct));
    setAttr(splitHandle, 'aria-valuetext', `${pct}% original, ${100 - pct}% JPEG`);
    if (!img) return;
    const s = cssScale(view.zoom, img, vp);
    const o = imageOrigin(view, img, vp);
    stage.classList.toggle('cmp-pannable', view.zoom !== 'fit' && (img.w * s > vp.w || img.h * s > vp.h));
    for (const [name, l] of Object.entries(layers) as [RenderLayer, LayerEl][]) {
      place(l.ov, { x: 0, y: 0, w: img.w, h: img.h }, o, s);
      l.ov.hidden = l.ovKey === '';
      // A crop of an older encode is never shown over a newer overview.
      const showDet = view.zoom !== 'fit' && l.detRect !== null && l.detKey !== '' && l.detKey === keyFor(name);
      l.det.hidden = !showDet;
      if (showDet && l.detRect) place(l.det, l.detRect, o, s);
    }
  }

  async function requestOverview(layer: RenderLayer, key: string): Promise<void> {
    if (!img) return;
    const l = layers[layer];
    const size = overviewSize(img, vp);
    const want = `${key}@${size.w}x${size.h}`;
    if (l.ovWant === want || l.ovKey === want) return;
    l.ovWant = want;
    const req: RenderRequest = { layer, x: 0, y: 0, w: img.w, h: img.h, outW: size.w, outH: size.h, gain };
    const r = await session.render(`ov-${layer}`, req);
    if (closed || l.ovWant !== want) return;
    l.ovWant = '';
    if (!r.ok) return renderFailed(r);
    if (keyFor(layer) !== key) {
      refresh();
      return;
    }
    draw(l.ov, r.value.pixels, r.value.width, r.value.height);
    drew();
    l.ovKey = want;
    layout();
  }

  async function requestDetail(layer: RenderLayer, key: string): Promise<void> {
    if (!img || view.zoom === 'fit') return;
    const l = layers[layer];
    const visible = visibleRect(view, img, vp);
    if (visible.w === 0 || visible.h === 0) return;
    if (l.detKey === key && l.detRect && contains(l.detRect, visible)) return;
    if (l.detWant && l.detWant.key === key && contains(l.detWant.rect, visible)) return;
    const rect = cropRect(view, img, vp);
    l.detWant = { key, rect };
    const req: RenderRequest = { layer, ...rect, outW: rect.w, outH: rect.h, gain };
    const r = await session.render(`det-${layer}`, req);
    if (closed || l.detWant?.rect !== rect) return;
    l.detWant = null;
    if (!r.ok) return renderFailed(r);
    if (keyFor(layer) !== key) {
      refresh();
      return;
    }
    draw(l.det, r.value.pixels, r.value.width, r.value.height);
    l.det.dataset.rect = `${rect.x},${rect.y},${rect.w},${rect.h}`; // read by the e2e tests
    drew();
    l.detKey = key;
    l.detRect = rect;
    layout();
  }

  /** Drop a layer's crop (and its overview) with any render still on its way. */
  function forget(l: LayerEl, overview: boolean): void {
    clearCanvas(l.det);
    l.detKey = '';
    l.detRect = null;
    l.detWant = null;
    if (!overview) return;
    clearCanvas(l.ov);
    l.ovKey = l.ovWant = '';
  }

  /**
   * Lay out, then request what the layers lack, most visible first: overviews
   * and crops of the visible layers, then (when the view is at rest) the
   * hidden overviews and the hidden one of original and JPEG, so switching
   * views is instant without delaying what is on screen.
   */
  let detailRound = 0;
  function refresh(): void {
    if (closed) return;
    layout();
    if (!img) return;
    const shown = visibleLayers();
    // A hidden difference layer gives back its crop, which only fits this view.
    const diff = layers.difference;
    if (!shown.includes('difference')) forget(diff, false);
    const round = ++detailRound; // outdates any earlier round still waiting
    const each = (list: readonly RenderLayer[], request: (l: RenderLayer, key: string) => Promise<void>) =>
      Promise.all(
        list.map((l) => {
          const key = keyFor(l);
          return key === null ? undefined : request(l, key);
        }),
      );
    const hidden = () => {
      if (round !== detailRound || drag !== null || closed) return;
      for (const l of RENDER_LAYERS.filter((x) => !shown.includes(x))) {
        const key = keyFor(l);
        if (key !== null) void requestOverview(l, key);
      }
      if (view.zoom === 'fit') return;
      for (const l of (['source', 'jpeg'] as const).filter((x) => !shown.includes(x))) {
        const key = keyFor(l);
        if (key !== null) void requestDetail(l, key);
      }
    };
    // An overview of an older key stays visible until the new one arrives.
    const overviews = each(shown, requestOverview);
    if (detailTimer !== null) clearTimeout(detailTimer);
    detailTimer = null;
    if (view.zoom === 'fit') {
      void overviews.then(hidden);
      return;
    }
    detailTimer = setTimeout(() => {
      detailTimer = null;
      if (round === detailRound) void each(shown, requestDetail).then(hidden);
    }, DETAIL_DELAY_MS);
  }

  // ------------------------------------------------------------ interaction
  function setMode(m: ViewMode): void {
    mode = m;
    modeGroup.sync();
    setText(announce, `${MODES.find((x) => x.value === m)?.label ?? m} view`);
    refresh();
  }

  function setZoom(z: Zoom, px?: number, py?: number): void {
    if (!img) return;
    view = zoomTo(view, z, img, vp, px, py);
    zoomGroup.sync();
    setText(announce, `Zoom ${zoomLabel(z)}`);
    refresh();
  }

  function panBy(dx: number, dy: number): void {
    if (!img) return;
    view = pan(view, img, vp, dx, dy);
    refresh();
  }

  let drag: { id: number; x: number; y: number; kind: 'pan' | 'split' } | null = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const kind = e.target === splitHandle ? 'split' : 'pan';
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, kind };
    stage.setPointerCapture(e.pointerId);
    if (kind === 'split') splitHandle.focus();
    else stage.focus();
    e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    if (drag.kind === 'split') {
      const r = stage.getBoundingClientRect();
      split = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      layout();
    } else {
      panBy(e.clientX - drag.x, e.clientY - drag.y);
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
  });
  const endDrag = (e: PointerEvent) => {
    if (drag?.id !== e.pointerId) return;
    drag = null;
    refresh(); // the hidden crop, skipped while dragging
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('dblclick', (e) => {
    if (e.target === splitHandle) return;
    const r = stage.getBoundingClientRect();
    setZoom(view.zoom === 'fit' ? 1 : 'fit', e.clientX - r.left, e.clientY - r.top);
  });
  stage.addEventListener(
    'wheel',
    (e) => {
      if (view.zoom === 'fit') return;
      e.preventDefault();
      panBy(-e.deltaX, -e.deltaY);
    },
    { passive: false },
  );
  stage.addEventListener('keydown', (e) => {
    if (e.target === splitHandle || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = (e.shiftKey ? 0.5 : 0.1) * Math.min(vp.w, vp.h);
    const k = e.key.toLowerCase();
    const mk = MODES.find((m) => m.key === k);
    if (e.key === 'ArrowLeft') panBy(step, 0);
    else if (e.key === 'ArrowRight') panBy(-step, 0);
    else if (e.key === 'ArrowUp') panBy(0, step);
    else if (e.key === 'ArrowDown') panBy(0, -step);
    else if (k === 'f' || k === '0') setZoom('fit');
    else if (k === '1') setZoom(1);
    else if (k === '2') setZoom(2);
    else if (k === '+' || k === '=') setZoom(stepZoom(view.zoom, 1));
    else if (k === '-') setZoom(stepZoom(view.zoom, -1));
    else if (mk) setMode(mk.value);
    else return;
    e.preventDefault();
  });
  splitHandle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') split = Math.max(0, split - step);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') split = Math.min(1, split + step);
    else if (e.key === 'Home') split = 0;
    else if (e.key === 'End') split = 1;
    else if (e.key === 'PageDown') split = Math.max(0, split - 0.1);
    else if (e.key === 'PageUp') split = Math.min(1, split + 0.1);
    else return;
    e.preventDefault();
    e.stopPropagation();
    layout();
  });

  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const ro =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          measure();
          if (img) view = clampView(view, img, vp);
          layout();
          if (resizeTimer !== null) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            resizeTimer = null;
            refresh();
          }, 150);
        })
      : null;
  ro?.observe(stage);

  dlg.addEventListener('close', () => {
    closed = true;
    ro?.disconnect();
    if (detailTimer !== null) clearTimeout(detailTimer);
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    session.close();
    for (const l of Object.values(layers)) forget(l, true);
  });

  modeGroup.sync();
  zoomGroup.sync();
  syncControls();
  measure();
  layout();
  void openPhoto();
  return dlg;
}
