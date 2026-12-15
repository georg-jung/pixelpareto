/**
 * The Simple and Photographer levels of the settings sidebar (docs/ux.md),
 * plus the preset radios Simple and Expert share. They show named choices
 * over the same Settings as Expert: a level never changes settings by
 * itself, and settings it cannot express show as "Custom" until the user
 * picks something.
 */

import type { ExistingPolicy } from '../batch/naming';
import type { ColorHandling, Prefs, Settings } from '../settings/model';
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
  presetMeta,
  SPEEDS,
  type SpeedId,
  stopMeta,
} from '../settings/presets';
import { helpButton } from './dialog';
import { type Child, h, nextId, setText } from './dom';
import type { Option } from './settings-panel';

/** What the levels need from the panel: state, updates and the shared controls. */
export interface Kit {
  st(): Settings;
  pf(): Prefs;
  setS(s: Settings): void;
  updS(patch: Partial<Settings>): void;
  /** Switches the level and moves focus to its radio in the level switch. */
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
  /** "Compare quality on one of your photos…", enabled once a folder with images is open. */
  compareButton(): HTMLButtonElement;
}

export const POLICY_LABEL: Record<ExistingPolicy, string> = { skip: 'Skip', keepBoth: 'Keep both', replace: 'Replace' };

/** Where the existing-JPEGs choice is, for messages that point to it (Simple does not show it). */
export function existingJpegsPlace(level: Prefs['level']): string {
  return level === 'simple' ? 'under Photographer → "Existing JPEGs"' : 'under "Existing JPEGs"';
}

/**
 * Where a control shared by several levels (existing JPEGs and subfolders,
 * the hidden-settings note) is placed; the panel moves the one node into
 * the slot of the visible level.
 */
export function slot(name: 'files' | 'note'): HTMLElement {
  return h('div', { class: 'slot', dataset: { slot: name } });
}

/**
 * The quality presets as a radio group: a list with purpose and size
 * (Simple, with a Custom entry when nothing matches) or compact tiles
 * (Expert). Each radio is named by the preset alone; the rest describes it.
 */
export function presetRadios(k: Kit, variant: 'list' | 'tiles', labelledBy: string): HTMLElement {
  const name = nextId('preset');
  const entry = (title: string, extra: Child, details: HTMLElement[], onPick?: () => void) => {
    const id = nextId('preset-o');
    details.forEach((d, i) => {
      d.id = `${id}-d${i}`;
    });
    const input = h('input', {
      type: 'radio',
      name,
      class: 'sr-only',
      'aria-labelledby': `${id}-n`,
      'aria-describedby': details.map((d) => d.id).join(' '),
    });
    if (onPick) {
      input.addEventListener('change', () => {
        if (input.checked) onPick();
      });
    }
    const cls = variant === 'list' ? 'choice' : 'preset';
    const face = h(
      'span',
      { class: `${cls}-face` },
      h('span', { class: `${cls}-name` }, h('span', { id: `${id}-n` }, title), extra),
      ...details,
    );
    return { input, label: h('label', { class: cls }, input, face) };
  };
  const presets = PRESETS.map((p) => {
    const details =
      variant === 'list'
        ? [h('span', { class: 'choice-size mono' }, p.typicalSize), h('span', { class: 'choice-sum' }, p.summary)]
        : [
            h('span', { class: 'preset-meta mono' }, presetMeta(p.values)),
            h('span', { class: 'preset-sum' }, p.typicalSize),
          ];
    const tag = variant === 'list' && p.id === 'balanced' ? h('span', { class: 'choice-tag' }, 'Recommended') : null;
    return { p, ...entry(p.name, tag, details, () => k.setS(applyPreset(k.st(), p.id))) };
  });
  // Settings that match no preset: a fourth, checked entry; choosing it changes nothing.
  const customSum = h('span', { class: 'choice-sum' });
  const custom = variant === 'list' ? entry('Custom', null, [customSum]) : null;
  k.onSync(() => {
    const s = k.st();
    const id = detectPreset(s);
    for (const { p, input } of presets) input.checked = p.id === id;
    if (custom) {
      custom.label.hidden = id !== 'custom';
      custom.input.checked = id === 'custom';
      setText(customSum, isLegacyDefault(s) ? 'Q90 · automatic chroma' : describeEncoder(s));
    }
  });
  return h(
    'div',
    { class: variant === 'list' ? 'choices' : 'presets', role: 'radiogroup', 'aria-labelledby': labelledBy },
    ...presets.map((x) => x.label),
    custom?.label ?? null,
  );
}

/** One line about active settings this level hides that slow conversion down, with a way to turn them off. */
export function hiddenNote(k: Kit): HTMLElement {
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

/** Shown while GPS is on but EXIF (which carries the coordinates) is off. Changes nothing itself. */
export function gpsNeedsExifHint(k: Kit): HTMLElement {
  const el = h('p', { class: 'hint warn-hint' }, 'GPS coordinates need camera & capture data (EXIF), which is off.');
  k.onSync(() => {
    const m = k.st().metadata;
    el.hidden = !(m.location && !m.exif);
  });
  return el;
}

// ------------------------------------------------------------ Simple

export function simpleView(k: Kit): HTMLElement {
  const headId = nextId('simple-q');
  const quality = h(
    'section',
    { class: 'sec' },
    k.sectionHead('JPEG quality', 'preset', null, headId),
    presetRadios(k, 'list', headId),
    h('p', { class: 'hint' }, 'Sizes: typical JPEG of a 24-megapixel photo.'),
  );

  const metaCustom = h('p', { class: 'hint' }, 'Custom photo information (see Photographer).');
  k.onSync(() => {
    const m = k.st().metadata;
    // The GPS switch moves Photography to and from "Photography + GPS";
    // Personal library is a preset of its own.
    metaCustom.hidden =
      detectMetadataPreset(m) === 'personal' || detectMetadataPreset({ ...m, location: false }) === 'photography';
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
    gpsNeedsExifHint(k),
    metaCustom,
  );

  const output = h('p', { class: 'output-line' });
  k.onSync(() => {
    const p = k.pf();
    const parts = ['Full resolution'];
    if (k.st().color === 'convertToSrgb') parts.push('converted to sRGB');
    parts.push(
      k.downloads ? 'downloaded' : 'next to the originals',
      `existing JPEGs: ${POLICY_LABEL[p.existingPolicy]}`,
    );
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
      slot('note'),
      quality,
      info,
      h('section', { class: 'sec' }, k.sectionHead('Output', null), output),
    ),
    h('div', { class: 'sec sec-actions' }, k.compareButton(), h('p', { class: 'customize' }, customize, ' →')),
  );
}

// ------------------------------------------------------------ Photographer

function detailSection(k: Kit): HTMLElement {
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
  // Moving the slider chooses a stop. While the settings are Custom it rests
  // on the nearest stop; clicking it or pressing Enter/Space takes that one.
  const choose = () => {
    const i = Number(range.value);
    if (detectStop(k.st()) !== i) k.setS(applyStop(k.st(), i));
  };
  range.addEventListener('input', choose);
  // A primary-button press on the slider itself, released there: not a
  // right-click, nor a drag that only ends over it.
  let armed = false;
  range.addEventListener('pointerdown', (e) => {
    armed = e.button === 0 && e.isPrimary;
    if (armed) window.addEventListener('pointerup', () => (armed = false), { once: true });
  });
  range.addEventListener('pointercancel', () => {
    armed = false;
  });
  range.addEventListener('pointerup', () => {
    if (armed) choose();
    armed = false;
  });
  range.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      choose();
    }
  });
  const hint = h('p', { class: 'hint', id: `${dId}-hint` });
  k.onSync(() => {
    const s = k.st();
    const at = detectStop(s);
    const i = at >= 0 ? at : nearestStop(s);
    if (range.value !== String(i)) range.value = String(i);
    range.style.setProperty('--fill', `${(i / last) * 100}%`);
    range.classList.toggle('is-custom', at < 0);
    const stop = DETAIL_STOPS[at];
    if (stop) {
      const preset = PRESETS.find((p) => p.values.quality === stop.quality);
      // Typical sizes were measured with balanced effort and standard progressive.
      const size =
        preset && s.effort === 'balanced' && s.progressive === 'standard'
          ? ` · ${preset.typicalSize} per 24 MP photo`
          : '';
      range.title = stopMeta(stop);
      range.setAttribute('aria-valuetext', `${stop.label}, ${stopMeta(stop)}`);
      setText(hint, `${stop.label} · ${stopMeta(stop)}${size}`);
    } else {
      const custom = `Custom (${describeEncoder({ ...s, effort: 'balanced', progressive: 'standard' })})`;
      range.title = custom;
      range.setAttribute('aria-valuetext', custom);
      setText(hint, `${custom}. Move the slider to choose a stop.`);
    }
  });
  // Labels for the ends and Balanced; the hint names the current stop.
  const labelled = new Set([0, DETAIL_STOPS.findIndex((d) => d.label === 'Balanced'), last]);
  return h(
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
      ...DETAIL_STOPS.flatMap((d, i) =>
        labelled.has(i) ? [h('span', { class: 'stop', style: `--at:${i / last}` }, d.label)] : [],
      ),
    ),
    hint,
  );
}

export function photographerView(k: Kit): HTMLElement {
  const speedCustom = h('p', { class: 'custom-line', 'aria-live': 'polite' });
  k.onSync(() => {
    const s = k.st();
    speedCustom.hidden = detectSpeed(s) !== 'custom';
    setText(speedCustom, `Custom (${s.effort} effort · ${s.progressive} progressive, set under Expert)`);
  });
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
    speedCustom,
  );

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
      slot('note'),
      detailSection(k),
      speed,
      color,
      info,
      h('section', { class: 'sec' }, k.sectionHead('Files', null), slot('files')),
    ),
    h('div', { class: 'sec sec-actions' }, k.compareButton()),
  );
}
