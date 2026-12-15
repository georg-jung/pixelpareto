/**
 * Settings sidebar: presets, quality, encoder, color, metadata, measurement
 * and batch preferences. Built once; `sync()` reflects the current state.
 */

import type { ExistingPolicy } from '../batch/naming';
import {
  type Chroma,
  type ColorHandling,
  chromaLabel,
  clampQuality,
  clampTarget,
  DEFAULT_TARGET,
  type Effort,
  effectiveChroma,
  MAX_TARGET,
  MAX_WORKERS,
  type MetadataSettings,
  MIN_TARGET,
  type Prefs,
  type Progressive,
  resolveChroma,
  type Settings,
} from '../settings/model';
import { applyPreset, detectPreset, PRESETS } from '../settings/presets';
import { helpButton } from './dialog';
import { type Child, h, nextId, setAttr, setText } from './dom';

export interface SettingsPanelDeps {
  get(): { settings: Settings; prefs: Prefs };
  setSettings(s: Settings): void;
  setPrefs(p: Prefs): void;
  reset(): void;
  autoWorkers: number;
}

export interface SettingsPanel {
  el: HTMLElement;
  sync(): void;
  /** Lock everything that must not change during a batch. */
  setLocked(locked: boolean): void;
  /** Update the worker count "Auto" stands for (depends on the planned images). */
  setAutoWorkers(n: number): void;
}

interface Option<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export function qualityHint(q: number): string {
  if (q >= 95) return 'Very high quality, for close scrutiny and printing.';
  if (q >= 88) return 'High quality: differences show only on close inspection.';
  if (q >= 75) return 'Good quality; fine artifacts visible under scrutiny.';
  return 'Artifacts likely in smooth areas such as skies.';
}

export function settingsPanel(deps: SettingsPanelDeps): SettingsPanel {
  const syncers: (() => void)[] = [];
  const st = () => deps.get().settings;
  const pf = () => deps.get().prefs;
  const updS = (patch: Partial<Settings>) => deps.setSettings({ ...st(), ...patch });
  const updP = (patch: Partial<Prefs>) => deps.setPrefs({ ...pf(), ...patch });

  function sectionHead(title: string, topic: string | null, extra?: Child): HTMLElement {
    return h(
      'div',
      { class: 'sec-head' },
      h('h3', { class: 'label' }, title),
      extra ?? null,
      topic ? helpButton(topic, title) : null,
    );
  }

  /** A radio group rendered as square tiles. */
  function segmented<T extends string>(
    legend: string,
    options: readonly Option<T>[],
    get: () => T,
    set: (v: T) => void,
    opts: { topic?: string; cols?: number; visibleLegend?: boolean } = {},
  ): HTMLFieldSetElement {
    const name = nextId('seg');
    const inputs = options.map((o) => {
      const input = h('input', { type: 'radio', name, value: o.value, class: 'sr-only' });
      input.addEventListener('change', () => {
        if (input.checked) set(o.value);
      });
      return { o, input };
    });
    const fs = h(
      'fieldset',
      { class: 'field' },
      h('legend', { class: opts.visibleLegend === false ? 'sr-only' : 'field-label' }, legend),
      opts.topic ? helpButton(opts.topic, legend) : null,
      h(
        'div',
        { class: 'seg', style: `--cols:${opts.cols ?? options.length}` },
        ...inputs.map(({ o, input }) =>
          h('label', { class: 'seg-opt' }, input, h('span', { class: 'seg-face' }, o.label)),
        ),
      ),
    );
    syncers.push(() => {
      const v = get();
      for (const { o, input } of inputs) input.checked = o.value === v;
    });
    return fs;
  }

  function toggle(label: string, get: () => boolean, set: (v: boolean) => void, hint?: string): HTMLElement {
    const id = nextId('tg');
    const hintId = hint ? `${id}-hint` : null;
    const input = h('input', {
      type: 'checkbox',
      role: 'switch',
      id,
      class: 'switch',
      'aria-describedby': hintId,
    });
    input.addEventListener('change', () => set(input.checked));
    syncers.push(() => {
      input.checked = get();
    });
    return h(
      'div',
      { class: 'toggle' },
      input,
      h('label', { for: id, class: 'toggle-label' }, label),
      hint ? h('p', { id: hintId, class: 'toggle-hint' }, hint) : null,
    );
  }

  // ---------------------------------------------------------- presets
  const presetName = nextId('preset');
  const presetInputs = PRESETS.map((p) => {
    const input = h('input', { type: 'radio', name: presetName, value: p.id, class: 'sr-only' });
    input.addEventListener('change', () => {
      if (input.checked) deps.setSettings(applyPreset(st(), p.id));
    });
    return { p, input };
  });
  const customBadge = h('span', { class: 'custom-tag', 'aria-live': 'polite' });
  const presetSection = h(
    'section',
    { class: 'sec', 'aria-labelledby': `${presetName}-h` },
    h(
      'div',
      { class: 'sec-head' },
      h('h3', { class: 'label', id: `${presetName}-h` }, 'Preset'),
      customBadge,
      helpButton('preset', 'Presets'),
    ),
    h(
      'div',
      { class: 'presets', role: 'radiogroup', 'aria-labelledby': `${presetName}-h` },
      ...presetInputs.map(({ p, input }) =>
        h(
          'label',
          { class: 'preset' },
          input,
          h(
            'span',
            { class: 'preset-face' },
            h('span', { class: 'preset-name' }, p.name),
            h('span', { class: 'preset-meta mono' }, `Q${p.values.quality} · ${chromaLabel(p.values.chroma)}`),
            h('span', { class: 'preset-sum' }, p.summary),
          ),
        ),
      ),
    ),
  );
  syncers.push(() => {
    const id = detectPreset(st());
    for (const { p, input } of presetInputs) input.checked = p.id === id;
    setText(customBadge, id === 'custom' ? 'Custom' : '');
    setAttr(customBadge, 'hidden', id !== 'custom');
  });

  // ---------------------------------------------------------- quality
  const qId = nextId('q');
  const range = h('input', {
    type: 'range',
    id: qId,
    min: 1,
    max: 100,
    step: 1,
    class: 'range',
    'aria-describedby': `${qId}-hint`,
  });
  const num = h('input', {
    type: 'number',
    min: 1,
    max: 100,
    step: 1,
    class: 'num mono',
    'aria-label': 'Quality value',
    inputmode: 'numeric',
  });
  const qHint = h('p', { class: 'hint', id: `${qId}-hint` });
  range.addEventListener('input', () => updS({ quality: clampQuality(Number(range.value)) }));
  num.addEventListener('change', () => {
    const v = Number(num.value);
    if (Number.isFinite(v)) updS({ quality: clampQuality(v) });
    else num.value = String(st().quality);
  });
  const qualitySection = h(
    'section',
    { class: 'sec' },
    h(
      'div',
      { class: 'sec-head' },
      h('label', { class: 'label', for: qId }, 'Quality', h('span', { class: 'start-tag' }, ' · start point')),
      helpButton('quality', 'Quality'),
    ),
    h('div', { class: 'quality-row' }, range, num),
    qHint,
  );
  syncers.push(() => {
    const q = st().quality;
    if (range.value !== String(q)) range.value = String(q);
    if (document.activeElement !== num && num.value !== String(q)) num.value = String(q);
    range.style.setProperty('--fill', `${q}%`);
    const t = st().targetSsimulacra2;
    qualitySection.classList.toggle('is-start-only', t !== null);
    setText(
      qHint,
      t === null
        ? qualityHint(q)
        : `Only the starting point: the target search picks the quality for SSIMULACRA2 ${t}.`,
    );
  });

  // ---------------------------------------------------------- encoder
  const chromaResolved = h('p', { class: 'hint mono' });
  syncers.push(() => {
    const s = st();
    setText(
      chromaResolved,
      s.chroma !== 'auto'
        ? ''
        : s.targetSsimulacra2 !== null
          ? `Auto → ${chromaLabel(effectiveChroma(s))} for target ${s.targetSsimulacra2}`
          : `Auto → ${chromaLabel(resolveChroma('auto', s.quality))} at quality ${s.quality}`,
    );
  });
  const encoder = h(
    'details',
    { class: 'sec sec-details' },
    h('summary', { class: 'label' }, 'Encoder details'),
    h(
      'div',
      { class: 'details-body' },
      segmented<Chroma>(
        'Chroma subsampling',
        [
          { value: 'auto', label: 'Auto' },
          { value: '444', label: '4:4:4' },
          { value: '422', label: '4:2:2' },
          { value: '420', label: '4:2:0' },
        ],
        () => st().chroma,
        (v) => updS({ chroma: v }),
        { topic: 'chroma' },
      ),
      chromaResolved,
      segmented<Progressive>(
        'Progressive',
        [
          { value: 'search', label: 'Search' },
          { value: 'standard', label: 'Standard' },
          { value: 'sequential', label: 'Sequential' },
        ],
        () => st().progressive,
        (v) => updS({ progressive: v }),
        { topic: 'progressive' },
      ),
      segmented<Effort>(
        'Effort',
        [
          { value: 'fast', label: 'Fast' },
          { value: 'balanced', label: 'Balanced' },
        ],
        () => st().effort,
        (v) => updS({ effort: v }),
        { topic: 'effort' },
      ),
      targetField(),
    ),
  );
  let encoderOpened = false;
  syncers.push(() => {
    // Show the advanced section when target mode is on at load.
    if (!encoderOpened && st().targetSsimulacra2 !== null) encoder.open = true;
    encoderOpened = true;
  });

  function targetField(): HTMLElement {
    const tId = nextId('target');
    const value = h('input', {
      type: 'number',
      id: `${tId}-v`,
      min: MIN_TARGET,
      max: MAX_TARGET,
      step: 1,
      class: 'num num-small mono',
      'aria-label': 'Target SSIMULACRA2 score',
      inputmode: 'decimal',
    });
    value.addEventListener('change', () => {
      const v = Number(value.value);
      if (value.value !== '' && Number.isFinite(v)) updS({ targetSsimulacra2: clampTarget(v) });
      else value.value = String(st().targetSsimulacra2 ?? DEFAULT_TARGET);
    });
    const row = h('div', { class: 'target-row' }, h('span', { class: 'muted small' }, 'Reach SSIMULACRA2'), value);
    syncers.push(() => {
      const t = st().targetSsimulacra2;
      row.hidden = t === null;
      if (t !== null && document.activeElement !== value && value.value !== String(t)) value.value = String(t);
    });
    return h(
      'div',
      { class: 'target' },
      h(
        'div',
        { class: 'field field-inline' },
        toggle(
          'Target quality (SSIMULACRA2)',
          () => st().targetSsimulacra2 !== null,
          (on) => updS({ targetSsimulacra2: on ? DEFAULT_TARGET : null }),
          'Smallest file reaching a measured score. 5–10× slower.',
        ),
        helpButton('target', 'Target quality'),
      ),
      row,
    );
  }

  // ---------------------------------------------------------- color
  const colorSection = h(
    'section',
    { class: 'sec' },
    sectionHead('Color', 'color'),
    segmented<ColorHandling>(
      'Color',
      [
        { value: 'preserve', label: 'Preserve' },
        { value: 'convertToSrgb', label: 'Wide gamut → sRGB' },
      ],
      () => st().color,
      (v) => updS({ color: v }),
      { visibleLegend: false },
    ),
  );

  // ---------------------------------------------------------- metadata
  const md = (k: keyof MetadataSettings, label: string, hint?: string) =>
    toggle(
      label,
      () => st().metadata[k],
      (v) => updS({ metadata: { ...st().metadata, [k]: v } }),
      hint,
    );
  const metadataSection = h(
    'section',
    { class: 'sec' },
    sectionHead('Metadata', 'metadata'),
    h(
      'div',
      { class: 'toggles' },
      md('icc', 'ICC profile', 'Off: none for sRGB; wide-gamut sources keep theirs unless converted to sRGB.'),
      md('exif', 'Camera & capture EXIF'),
      md(
        'location',
        'GPS location',
        'Off: coordinates and place fields are removed (not places typed into captions or keywords).',
      ),
      md('xmp', 'XMP (title, keywords, rating, copyright)'),
      md('editHistory', 'Edit history (Lightroom develop settings)'),
      md('iptc', 'IPTC'),
      md('dpi', 'Print resolution (DPI)'),
      md('serialNumbers', 'Camera & lens serial numbers'),
    ),
  );

  // ---------------------------------------------------------- measurement
  const measureSection = h(
    'section',
    { class: 'sec' },
    sectionHead('Quality check', 'measure'),
    toggle(
      'Measure SSIMULACRA2 & PSNR',
      () => st().measure === 'full',
      (v) => updS({ measure: v ? 'full' : 'off' }),
      'Roughly triples conversion time for 24 MP photos. Always on in target mode.',
    ),
  );

  const encoderFieldset = h(
    'fieldset',
    { class: 'lockable' },
    h('legend', { class: 'sr-only' }, 'Conversion settings'),
    presetSection,
    qualitySection,
    encoder,
    colorSection,
    metadataSection,
    measureSection,
  );

  // ---------------------------------------------------------- batch prefs
  const workersId = nextId('workers');
  const autoOption = h('option', { value: 'auto' }, `Auto (${deps.autoWorkers})`);
  const workers = h(
    'select',
    { id: workersId, class: 'select mono' },
    autoOption,
    ...Array.from({ length: MAX_WORKERS }, (_, i) => h('option', { value: String(i + 1) }, String(i + 1))),
  );
  workers.addEventListener('change', () => {
    updP({ workers: workers.value === 'auto' ? 'auto' : Number(workers.value) });
  });
  syncers.push(() => {
    const w = pf().workers;
    workers.value = w === 'auto' ? 'auto' : String(w);
  });

  const prefsFieldset = h(
    'fieldset',
    { class: 'lockable' },
    h('legend', { class: 'sr-only' }, 'Folder options'),
    segmented<ExistingPolicy>(
      'Existing JPEGs',
      [
        { value: 'skip', label: 'Skip' },
        { value: 'keepBoth', label: 'Keep both' },
        { value: 'replace', label: 'Replace' },
      ],
      () => pf().existingPolicy,
      (v) => updP({ existingPolicy: v }),
      { topic: 'existing' },
    ),
    h(
      'div',
      { class: 'field field-inline' },
      toggle(
        'Include subfolders',
        () => pf().recursive,
        (v) => updP({ recursive: v }),
      ),
      helpButton('recursive', 'Subfolders'),
    ),
  );

  const filesSection = h(
    'section',
    { class: 'sec' },
    sectionHead('Files & performance', null),
    prefsFieldset,
    h(
      'div',
      { class: 'field field-row' },
      h('label', { class: 'field-label', for: workersId }, 'Parallel workers'),
      helpButton('workers', 'Parallel workers'),
      workers,
    ),
  );

  const lockNote = h('p', { class: 'lock-note', hidden: true }, 'Settings are locked while a batch runs.');
  const resetBtn = h('button', { type: 'button', class: 'btn btn-quiet btn-small' }, 'Reset to defaults');
  resetBtn.addEventListener('click', () => deps.reset());

  const el = h(
    'aside',
    { class: 'sidebar', 'aria-label': 'Settings' },
    h('div', { class: 'sidebar-head' }, h('h2', { class: 'sidebar-title' }, 'Settings'), resetBtn),
    lockNote,
    encoderFieldset,
    filesSection,
  );

  // Disable the settings themselves so the explanation buttons remain usable.
  const controls = el.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.lockable input, .lockable select');
  return {
    el,
    sync() {
      for (const f of syncers) f();
    },
    setAutoWorkers(n: number) {
      setText(autoOption, `Auto (${n})`);
    },
    setLocked(locked: boolean) {
      if (resetBtn.disabled === locked) return;
      for (const control of controls) control.disabled = locked;
      resetBtn.disabled = locked;
      lockNote.hidden = !locked;
    },
  };
}
