/**
 * The Simple and Photographer levels of the settings sidebar (docs/ux.md).
 * They show named choices over the same Settings as Expert: a level never
 * changes settings by itself, and settings it cannot express show as
 * "Custom (…)" until the user picks something.
 */

import type { ExistingPolicy } from '../batch/naming';
import { type ColorHandling, chromaLabel, type Prefs, type Settings } from '../settings/model';
import {
  applyMetadataPreset,
  applyPreset,
  applySpeed,
  applyStop,
  DETAIL_STOPS,
  describeEncoder,
  detectMetadataPreset,
  detectPreset,
  detectSpeed,
  detectStop,
  isLegacyDefault,
  METADATA_PRESETS,
  type MetadataPresetId,
  nearestStop,
  PRESETS,
  SPEEDS,
  type SpeedId,
} from '../settings/presets';
import { helpButton } from './dialog';
import { type Child, h, nextId, setText } from './dom';

export interface Option<T extends string> {
  value: T;
  label: string;
}

/** What the levels need from the panel: state, updates and the shared controls. */
export interface Kit {
  st(): Settings;
  pf(): Prefs;
  setS(s: Settings): void;
  updS(patch: Partial<Settings>): void;
  updP(patch: Partial<Prefs>): void;
  setLevel(level: Prefs['level']): void;
  onSync(f: () => void): void;
  /** JPEGs are downloaded instead of written next to the originals. */
  downloads: boolean;
  sectionHead(title: string, topic: string | null, extra?: Child, id?: string): HTMLElement;
  segmented<T extends string>(
    legend: string,
    options: readonly Option<T>[],
    get: () => T | null,
    set: (v: T) => void,
    opts?: { topic?: string; cols?: number; visibleLegend?: boolean },
  ): HTMLFieldSetElement;
  toggle(label: string, get: () => boolean, set: (v: boolean) => void, hint?: string): HTMLElement;
  /** Existing JPEGs and subfolders. */
  filesFields(): HTMLElement;
  /** "Compare quality on one of your photos…", enabled once a folder with images is open. */
  compareButton(): HTMLButtonElement;
}

export const POLICY_LABEL: Record<ExistingPolicy, string> = { skip: 'Skip', keepBoth: 'Keep both', replace: 'Replace' };

/** One line about active settings this level hides that slow conversion down, with a way to turn them off. */
function hiddenNote(k: Kit): HTMLElement {
  const text = h('span');
  const off = h('button', { type: 'button', class: 'linkbtn' }, 'Turn off');
  off.addEventListener('click', () => k.updS({ measure: 'off', targetSsimulacra2: null }));
  const el = h('p', { class: 'hidden-note' }, text, ' ', off);
  k.onSync(() => {
    const s = k.st();
    const t = s.targetSsimulacra2;
    el.hidden = t === null && s.measure === 'off';
    setText(
      text,
      t !== null
        ? `Target quality is on (SSIMULACRA2 ${t}): 5–10× slower.`
        : 'Quality check (SSIMULACRA2 & PSNR) is on: about 45 s per 24 MP photo.',
    );
  });
  return el;
}

function customLine(k: Kit, describe: () => string | null): HTMLElement {
  const el = h('p', { class: 'custom-line', 'aria-live': 'polite' });
  k.onSync(() => {
    const d = describe();
    el.hidden = d === null;
    setText(el, d ?? '');
  });
  return el;
}

// ------------------------------------------------------------ Simple

export function simpleView(k: Kit): HTMLElement {
  const name = nextId('simple-q');
  const headId = `${name}-h`;
  const inputs = PRESETS.map((p) => {
    const input = h('input', { type: 'radio', name, value: p.id, class: 'sr-only' });
    input.addEventListener('change', () => {
      if (input.checked) k.setS(applyPreset(k.st(), p.id));
    });
    return { p, input };
  });
  // Settings that match no preset are a fourth, checked entry; choosing it changes nothing.
  const customInput = h('input', { type: 'radio', name, value: 'custom', class: 'sr-only' });
  const customSum = h('span', { class: 'choice-sum' });
  const customRow = h(
    'label',
    { class: 'choice' },
    customInput,
    h('span', { class: 'choice-face' }, h('span', { class: 'choice-name' }, 'Custom'), customSum),
  );
  k.onSync(() => {
    const s = k.st();
    const id = detectPreset(s);
    for (const { p, input } of inputs) input.checked = p.id === id;
    customRow.hidden = id !== 'custom';
    customInput.checked = id === 'custom';
    setText(customSum, isLegacyDefault(s) ? `quality ${s.quality} (your earlier setting)` : describeEncoder(s));
  });
  const quality = h(
    'section',
    { class: 'sec', 'aria-labelledby': headId },
    k.sectionHead('JPEG quality', 'preset', null, headId),
    h(
      'div',
      { class: 'choices', role: 'radiogroup', 'aria-labelledby': headId },
      ...inputs.map(({ p, input }) =>
        h(
          'label',
          { class: 'choice' },
          input,
          h(
            'span',
            { class: 'choice-face' },
            h(
              'span',
              { class: 'choice-name' },
              p.name,
              p.id === 'balanced' ? h('span', { class: 'choice-tag' }, 'Recommended') : null,
            ),
            h('span', { class: 'choice-size mono' }, p.typicalSize),
            h('span', { class: 'choice-sum' }, p.summary),
          ),
        ),
      ),
      customRow,
    ),
    h('p', { class: 'hint' }, 'Sizes: typical JPEG of a 24-megapixel photo.'),
  );

  const metaCustom = h('p', { class: 'hint' }, 'Custom photo information (see Photographer).');
  k.onSync(() => {
    const m = k.st().metadata;
    metaCustom.hidden = detectMetadataPreset({ ...m, location: false }) === 'photography';
  });
  const info = h(
    'section',
    { class: 'sec' },
    k.sectionHead('Photo information', 'metadata'),
    k.toggle(
      'Include GPS location',
      () => k.st().metadata.location,
      (v) => k.updS({ metadata: { ...k.st().metadata, location: v } }),
      'Off: coordinates and place fields are removed.',
    ),
    metaCustom,
  );

  const output = h('p', { class: 'output-line' });
  k.onSync(() => {
    const p = k.pf();
    const parts = [
      'Full resolution',
      k.downloads ? 'downloaded' : 'next to the originals',
      `existing JPEGs: ${POLICY_LABEL[p.existingPolicy]}`,
    ];
    if (p.recursive) parts.push('subfolders included');
    setText(output, parts.join(' · '));
  });

  const customize = h('button', { type: 'button', class: 'linkbtn' }, 'Customize settings');
  customize.addEventListener('click', () => k.setLevel('photographer'));

  return h(
    'div',
    { class: 'level-view' },
    h(
      'fieldset',
      { class: 'lockable' },
      h('legend', { class: 'sr-only' }, 'Conversion settings'),
      hiddenNote(k),
      quality,
      info,
      h('section', { class: 'sec' }, k.sectionHead('Output', null), output),
    ),
    h('div', { class: 'sec sec-actions' }, k.compareButton(), h('p', { class: 'customize' }, customize, ' →')),
  );
}

// ------------------------------------------------------------ Photographer

export function photographerView(k: Kit): HTMLElement {
  // 1. Detail: six stops; quality and chroma only.
  const dId = nextId('detail');
  const last = DETAIL_STOPS.length - 1;
  const range = h('input', {
    type: 'range',
    id: dId,
    min: 0,
    max: last,
    step: 1,
    class: 'range detail-range',
    'aria-describedby': `${dId}-hint`,
  });
  range.addEventListener('input', () => k.setS(applyStop(k.st(), Number(range.value))));
  const detailHint = h('p', { class: 'hint', id: `${dId}-hint` });
  k.onSync(() => {
    const s = k.st();
    const at = detectStop(s);
    const i = at >= 0 ? at : nearestStop(s);
    if (range.value !== String(i)) range.value = String(i);
    range.style.setProperty('--fill', `${(i / last) * 100}%`);
    const stop = DETAIL_STOPS[i];
    const tip = stop ? `Quality ${stop.quality} · ${chromaLabel(stop.chroma)}` : '';
    range.title = tip;
    if (at >= 0 && stop) {
      range.setAttribute('aria-valuetext', `${stop.label}, ${tip}`);
      const preset = PRESETS.find((p) => p.values.quality === stop.quality && p.values.chroma === stop.chroma);
      setText(detailHint, `${stop.label} · ${tip}${preset ? ` · ${preset.typicalSize} per 24 MP photo` : ''}`);
    } else {
      const custom = `Custom (${describeEncoder({ ...s, effort: 'balanced', progressive: 'standard' })})`;
      range.setAttribute('aria-valuetext', custom);
      setText(detailHint, `${custom}. Move the slider to choose a level.`);
    }
  });
  const detail = h(
    'section',
    { class: 'sec' },
    h(
      'div',
      { class: 'sec-head' },
      h('label', { class: 'label', for: dId }, 'How much detail?'),
      helpButton('detail', 'Detail'),
    ),
    range,
    h(
      'div',
      { class: 'stops', 'aria-hidden': 'true' },
      ...DETAIL_STOPS.map((d, i) => h('span', { class: 'stop', style: `--at:${i / last}` }, d.label)),
    ),
    detailHint,
  );

  // 2. Speed: effort and progressive mode together.
  const speed = h(
    'section',
    { class: 'sec' },
    k.sectionHead('Speed', 'speed'),
    k.segmented<SpeedId>(
      'Speed',
      SPEEDS.map((x) => ({ value: x.id, label: x.label })),
      () => {
        const id = detectSpeed(k.st());
        return id === 'custom' ? null : id;
      },
      (v) => k.setS(applySpeed(k.st(), v)),
      { visibleLegend: false },
    ),
    customLine(k, () => {
      const s = k.st();
      return detectSpeed(s) === 'custom'
        ? `Custom (${s.effort} effort · ${s.progressive} progressive, set under Expert)`
        : null;
    }),
  );

  // 3. Color.
  const color = h(
    'section',
    { class: 'sec' },
    k.sectionHead('Color', 'color'),
    k.segmented<ColorHandling>(
      'Color',
      [
        { value: 'preserve', label: 'Keep original colors' },
        { value: 'convertToSrgb', label: 'Convert to sRGB' },
      ],
      () => k.st().color,
      (v) => k.updS({ color: v }),
      { visibleLegend: false },
    ),
  );

  // 4. Photo information.
  const infoHint = h('p', { class: 'hint' });
  k.onSync(() => {
    const id = detectMetadataPreset(k.st().metadata);
    setText(
      infoHint,
      id === 'custom'
        ? 'Custom photo information: the individual switches are under Expert.'
        : (METADATA_PRESETS.find((p) => p.id === id)?.summary ?? ''),
    );
  });
  const info = h(
    'section',
    { class: 'sec' },
    k.sectionHead('Photo information', 'metadata'),
    k.segmented<MetadataPresetId>(
      'Photo information',
      METADATA_PRESETS.map((p) => ({ value: p.id, label: p.name })),
      () => {
        const id = detectMetadataPreset(k.st().metadata);
        return id === 'custom' ? null : id;
      },
      (v) => k.setS(applyMetadataPreset(k.st(), v)),
      { visibleLegend: false },
    ),
    infoHint,
  );

  return h(
    'div',
    { class: 'level-view' },
    h(
      'fieldset',
      { class: 'lockable' },
      h('legend', { class: 'sr-only' }, 'Conversion settings'),
      hiddenNote(k),
      detail,
      speed,
      color,
      info,
      h('section', { class: 'sec' }, k.sectionHead('Files', null), k.filesFields()),
    ),
    h('div', { class: 'sec sec-actions' }, k.compareButton()),
  );
}
