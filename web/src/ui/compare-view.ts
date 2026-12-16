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
import { applyCompare, CompareSession, type CompareSettings, pickCompare, type SessionState } from './compare-session';
import { createStage, radioGroup } from './compare-stage';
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
type Layer = 'source' | 'jpeg' | 'difference';
const MODES: { value: ViewMode; label: string; key: string }[] = [
  { value: 'split', label: 'Split', key: 's' },
  { value: 'source', label: 'Original', key: 'o' },
  { value: 'jpeg', label: 'JPEG', key: 'j' },
  { value: 'difference', label: 'Difference', key: 'd' },
];
const GAINS = [4, 8, 16, 32] as const;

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
  let state: SessionState | null = null;
  let closed = false;

  // ------------------------------------------------------------ stage
  const stage = createStage<Layer>({
    layers: ['source', 'jpeg', 'difference'],
    label: 'Original and JPEG',
    hint: 'Drag or arrow keys: pan · F, 1, 2: fit, 100%, 200% · S, O, J, D: split, original, JPEG, difference · double-click: 100% at that point',
    keyFor,
    visible: visibleLayers,
    keepDetail: ['source', 'jpeg'],
    render: (slot, req) => session.render(slot, req),
    gain: () => gain,
    onKey(e) {
      const mk = MODES.find((m) => m.key === e.key.toLowerCase());
      if (mk) setMode(mk.value);
      return !!mk;
    },
    onLayout() {
      stage.el.dataset.mode = mode;
      gainField.hidden = mode !== 'difference';
      const tags: Record<ViewMode, [string, string]> = {
        split: ['Original', 'JPEG'],
        source: ['Original', ''],
        jpeg: ['JPEG', ''],
        difference: [`Difference ×${gain}`, ''],
      };
      setText(stage.tagLeft, tags[mode][0]);
      setText(stage.tagRight, tags[mode][1]);
      stage.tagRight.hidden = !tags[mode][1];
    },
    onRenderFailed: (r) => renderFailed(r),
    onDrew: () => drew(),
    split: {
      layer: 'jpeg',
      active: () => mode === 'split',
      label: 'Split between original and JPEG',
      valueText: (pct) => `${pct}% original, ${100 - pct}% JPEG`,
    },
  });

  // ------------------------------------------------------------ toolbar
  const modeGroup = radioGroup(
    'View',
    MODES,
    () => mode,
    (v) => setMode(v),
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
    stage.refresh();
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
    stage.zoomGroup,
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

  const main = h('div', { class: 'cmp-main' }, toolbar, stage.el, stage.hint, stage.announce);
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
  function renderFailed(r: { code: string; message: string }): void {
    if (closed) return;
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
    stage.setBusy(encoding ? s.progress : null);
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

    if (info) stage.setImage({ w: info.width, h: info.height });
    if (s.sourceGeneration !== lastSourceGen || s.jpegGeneration !== lastJpegGen) {
      lastSourceGen = s.sourceGeneration;
      lastJpegGen = s.jpegGeneration;
      stage.refresh();
    }
  }

  let photoToken = 0;
  async function openPhoto(): Promise<void> {
    const p = deps.photos[photo];
    if (!p) return;
    const token = ++photoToken;
    // Forget the previous photo first, so nothing re-encodes it under this name.
    session.clear();
    stage.setImage(null);
    setAttr(stage.el, 'aria-label', `Original and JPEG of ${p.label}`);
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
  function visibleLayers(): Layer[] {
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
  function keyFor(layer: Layer): string | null {
    if (!state?.info) return null;
    if (layer === 'source') return `s${state.sourceGeneration}`;
    if (!state.jpegReady || !state.report) return null;
    return layer === 'jpeg' ? `j${state.jpegGeneration}` : `d${state.jpegGeneration}x${gain}`;
  }

  function setMode(m: ViewMode): void {
    mode = m;
    modeGroup.sync();
    setText(stage.announce, `${MODES.find((x) => x.value === m)?.label ?? m} view`);
    stage.refresh();
  }

  dlg.addEventListener('close', () => {
    closed = true;
    session.close();
    stage.destroy();
  });

  modeGroup.sync();
  syncControls();
  stage.refresh();
  void openPhoto();
  return dlg;
}
