/**
 * Settings sidebar: the level switch (Simple · Photographer · Expert), then
 * the controls of the chosen level. All three views are built once over the
 * same settings and shown or hidden; `sync()` reflects the current state.
 * Expert (this file) has every control; Simple and Photographer live in
 * settings-levels.ts.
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
  type Level,
  MAX_TARGET,
  MAX_WORKERS,
  type MetadataSettings,
  MIN_TARGET,
  POLICY_VALUES,
  type Prefs,
  type Progressive,
  resolveChroma,
  type Settings,
} from '../settings/model';
import { detectPreset } from '../settings/presets';
import { helpButton } from './dialog';
import { type Child, h, nextId, segFace, setAttr, setText } from './dom';
import {
  gpsNeedsExifHint,
  hiddenNote,
  type Kit,
  POLICY_LABEL,
  photographerView,
  presetRadios,
  simpleView,
  slot,
} from './settings-levels';

export interface Option<T extends string> {
  value: T;
  label: string;
}

export interface SettingsPanelDeps {
  get(): { settings: Settings; prefs: Prefs };
  setSettings(s: Settings): void;
  setPrefs(p: Prefs): void;
  reset(): void;
  autoWorkers: number;
  /** JPEGs are downloaded instead of written next to the originals. */
  downloads: boolean;
  /** Open the comparison view (the button in Simple and Photographer). */
  compare(): void;
  /** Open "Find your sweet spot" (next to the comparison button). */
  sweetSpot(): void;
}

export interface SettingsPanel {
  el: HTMLElement;
  sync(): void;
  /** Lock everything that must not change during a batch. */
  setLocked(locked: boolean): void;
  /** Whether a folder with images is open and the comparison can start. */
  setCompareEnabled(enabled: boolean): void;
}

export function qualityHint(q: number): string {
  if (q >= 95) return 'Very high quality, for very close inspection and fine textures.';
  if (q >= 87) return 'High quality: differences show only on close inspection.';
  if (q >= 75) return 'Good quality; fine artifacts visible under scrutiny.';
  return 'Artifacts likely in smooth areas such as skies.';
}

export function settingsPanel(deps: SettingsPanelDeps): SettingsPanel {
  const syncers: (() => void)[] = [];
  const syncAll = () => {
    for (const f of syncers) f();
  };
  let locked = false;
  const st = () => deps.get().settings;
  const pf = () => deps.get().prefs;
  const updS = (patch: Partial<Settings>) => deps.setSettings({ ...st(), ...patch });
  const updP = (patch: Partial<Prefs>) => deps.setPrefs({ ...pf(), ...patch });

  function sectionHead(title: string, topic: string | null, extra?: Child, id?: string): HTMLElement {
    return h(
      'div',
      { class: 'sec-head' },
      h('h3', { class: 'label', id }, title),
      extra ?? null,
      topic ? helpButton(topic, title) : null,
    );
  }

  /** A radio group rendered as square tiles. */
  function segmented<T extends string>(
    legend: string,
    options: readonly Option<T>[],
    get: () => T | null,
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
        ...inputs.map(({ o, input }) => h('label', { class: 'seg-opt' }, input, segFace(o.label))),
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

  // ---------------------------------------------------------- levels kit
  const compareButtons: HTMLButtonElement[] = [];
  const kit: Kit = {
    st,
    pf,
    setS: (s) => deps.setSettings(s),
    updS,
    setLevel: (level) => {
      updP({ level });
      kit.focusLevel();
    },
    focusLevel: () => levelSwitch.querySelector<HTMLInputElement>('input:checked')?.focus(),
    onSync: (f) => syncers.push(f),
    downloads: deps.downloads,
    sectionHead,
    segmented,
    toggle,
    compareButtons() {
      const button = (label: string, open: () => void) => {
        const b = h(
          'button',
          { type: 'button', class: 'btn btn-small', 'aria-haspopup': 'dialog', disabled: true },
          label,
        );
        b.addEventListener('click', open);
        compareButtons.push(b);
        return b;
      };
      return [
        button('Compare quality on one of your photos…', () => deps.compare()),
        button('Find your sweet spot…', () => deps.sweetSpot()),
      ];
    },
  };

  // ---------------------------------------------------------- presets
  const presetHead = nextId('preset-h');
  const customBadge = h('span', { class: 'custom-tag', 'aria-live': 'polite' });
  const presetSection = h(
    'section',
    { class: 'sec' },
    sectionHead('Preset', 'preset', customBadge, presetHead),
    presetRadios(kit, 'tiles', presetHead),
  );
  syncers.push(() => {
    const custom = detectPreset(st()) === 'custom';
    setText(customBadge, custom ? 'Custom' : '');
    setAttr(customBadge, 'hidden', !custom);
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
  const qHint = h('p', { class: 'hint hint-steady', id: `${qId}-hint` });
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
      gpsNeedsExifHint(kit),
      md('xmp', 'XMP (title, keywords, rating)'),
      md('editHistory', 'Edit history (Lightroom develop settings)'),
      md('iptc', 'IPTC'),
      md('dpi', 'Print resolution (DPI)'),
      md('serialNumbers', 'Camera & lens serial numbers'),
      md(
        'copyright',
        'Creator and copyright',
        'Kept even with EXIF, XMP or IPTC off; off removes it from all of them.',
      ),
    ),
  );

  // ---------------------------------------------------------- measurement
  // Target mode always measures: show the switch on and disabled there,
  // without changing the stored `measure` setting.
  const measureToggle = toggle(
    'Measure fidelity (SSIMULACRA2 & PSNR)',
    () => st().measure === 'full' || st().targetSsimulacra2 !== null,
    (v) => updS({ measure: v ? 'full' : 'off' }),
    'Roughly triples conversion time (much more in Safari). Always on in target mode.',
  );
  const measureInput = measureToggle.querySelector('input') as HTMLInputElement;
  syncers.push(() => {
    measureInput.disabled = locked || st().targetSsimulacra2 !== null;
  });

  const measureSection = h('section', { class: 'sec' }, sectionHead('Measure fidelity', 'measure'), measureToggle);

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
  /** Existing JPEGs and subfolders: one node, shown in Photographer or Expert. */
  const files = h(
    'fieldset',
    { class: 'lockable' },
    h('legend', { class: 'sr-only' }, 'Folder options'),
    segmented<ExistingPolicy>(
      'Existing JPEGs',
      POLICY_VALUES.map((v) => ({ value: v, label: POLICY_LABEL[v] })),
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

  const filesSection = h(
    'section',
    { class: 'sec' },
    sectionHead('Files & performance', null),
    slot('files'),
    h(
      'div',
      { class: 'field field-row' },
      h('label', { class: 'field-label', for: workersId }, 'Parallel workers'),
      helpButton('workers', 'Parallel workers'),
      workers,
    ),
  );

  // ---------------------------------------------------------- levels
  const views: Record<Level, HTMLElement> = {
    simple: simpleView(kit),
    photographer: photographerView(kit),
    expert: h('div', { class: 'level-view' }, encoderFieldset, filesSection),
  };
  const shared = { files, note: hiddenNote(kit) };
  const levelSwitch = h(
    'div',
    { class: 'level-switch' },
    segmented<Level>(
      'Settings level',
      [
        { value: 'simple', label: 'Simple' },
        { value: 'photographer', label: 'Photographer' },
        { value: 'expert', label: 'Expert' },
      ],
      () => pf().level,
      (level) => updP({ level }),
      { visibleLegend: false },
    ),
  );
  /** Shared controls move into the visible level's slot (they stay in the panel otherwise). */
  function placeShared(level: Level): void {
    for (const [name, node] of Object.entries(shared)) {
      const target = views[level].querySelector(`[data-slot="${name}"]`);
      if (target && node.parentElement !== target) target.append(node);
    }
  }
  placeShared('photographer');
  syncers.push(() => {
    const level = pf().level;
    for (const [k, v] of Object.entries(views)) v.hidden = k !== level;
    placeShared(level);
  });

  const lockNote = h('p', { class: 'lock-note', hidden: true }, 'Settings are locked while a batch runs.');
  const resetBtn = h('button', { type: 'button', class: 'btn btn-quiet btn-small' }, 'Reset to defaults');
  resetBtn.addEventListener('click', () => deps.reset());

  const el = h(
    'aside',
    { class: 'sidebar', 'aria-label': 'Settings' },
    h('div', { class: 'sidebar-head' }, h('h2', { class: 'sidebar-title' }, 'Settings'), resetBtn),
    levelSwitch,
    lockNote,
    views.simple,
    views.photographer,
    views.expert,
  );

  let compareEnabled = false;
  return {
    el,
    sync: syncAll,
    setLocked(on: boolean) {
      if (locked === on) return;
      locked = on;
      // Disable the settings themselves so the explanation buttons remain usable.
      const controls = el.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
        '.lockable input, .lockable select, .lockable button:not(.help)',
      );
      for (const control of controls) control.disabled = on;
      resetBtn.disabled = on;
      lockNote.hidden = !on;
      // Controls disabled for their own reasons (target mode) re-apply them.
      syncAll();
    },
    setCompareEnabled(enabled: boolean) {
      if (compareEnabled === enabled) return;
      compareEnabled = enabled;
      for (const b of compareButtons) b.disabled = !enabled;
    },
  };
}
