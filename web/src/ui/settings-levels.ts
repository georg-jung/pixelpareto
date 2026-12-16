/**
 * The Simple and Photographer levels of the settings sidebar (docs/ux.md),
 * plus the preset radios Simple and Expert share. They show named choices
 * over the same Settings as Expert: a level never changes settings by
 * itself, and settings it cannot express show as "Custom" until the user
 * picks something.
 */

import type { ExistingPolicy } from '../batch/naming';
import { type ColorHandling, chromaLabel, type Prefs, resolveChroma, type Settings } from '../settings/model';
import {
  applyMetadataPreset,
  applyPreset,
  applySpeed,
  applyStop,
  DETAIL_STOPS,
  describeEncoder,
  describeSpeed,
  detectMetadataPreset,
  detectPreset,
  detectSpeed,
  detectStop,
  METADATA_PRESETS,
  type MetadataPresetId,
  nearestStop,
  PRESETS,
  presetMeta,
  SPEEDS,
  type SpeedId,
  simpleSweetSpot,
  sizeText,
  stopLabel,
  stopMeta,
  sweetSpotStop,
  typicalMb,
  vsBalanced,
} from '../settings/presets';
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
  /** Moves focus to the checked radio of the level switch. */
  focusLevel(): void;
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
  /**
   * "Compare quality on one of your photos…" and "Find your sweet spot…",
   * enabled once a folder with images is open.
   */
  compareButtons(): HTMLButtonElement[];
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
  // `tags` ("Recommended", "Your sweet spot") are part of the description too.
  const entry = (title: string, tags: HTMLElement[], details: HTMLElement[], onPick?: () => void) => {
    const id = nextId('preset-o');
    details = [...tags, ...details];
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
      h('span', { class: `${cls}-name` }, h('span', { id: `${id}-n` }, title), ...tags),
      ...details.filter((d) => !tags.includes(d)),
    );
    return { input, label: h('label', { class: cls }, input, face) };
  };
  const presets = PRESETS.map((p) => {
    // Presets are stops measured with their own effort and progressive mode.
    const mb = typicalMb(p.values) as number;
    const details =
      variant === 'list'
        ? [h('span', { class: 'choice-size' }, sizeLine(mb)), h('span', { class: 'choice-sum' }, p.summary)]
        : [
            h('span', { class: 'preset-meta mono' }, presetMeta(p.values)),
            h('span', { class: 'preset-sum' }, sizeText(mb)),
          ];
    // Simple only. The mark is filled in when the remembered sweet spot equals
    // this preset; empty (and not shown) otherwise.
    const mark = variant === 'list' ? h('span', { class: 'choice-tag' }) : null;
    const recommended = p.id === 'balanced' && mark ? h('span', { class: 'choice-tag' }, 'Recommended') : null;
    const tags = [recommended, mark].filter((t) => t !== null);
    return { p, mark, ...entry(p.name, tags, details, () => k.setS(applyPreset(k.st(), p.id))) };
  });
  // The stop "Find your sweet spot" remembered (Simple only): a choice of its
  // own unless it is one of the presets, which then carries a tag.
  const sweetSize = h('span', { class: 'choice-size' });
  const sweet =
    variant === 'list'
      ? entry(
          'Your sweet spot',
          [],
          [sweetSize, h('span', { class: 'choice-sum' }, 'Based on your visual preference.')],
          () => {
            // Like a preset: the stop at Optimized speed.
            const i = sweetSpotStop(k.pf().sweetSpot);
            if (i >= 0) k.setS(applySpeed(applyStop(k.st(), i), 'optimized'));
          },
        )
      : null;
  // Settings that match no choice: a further, checked entry; choosing it changes nothing.
  const customSum = h('span', { class: 'choice-sum' });
  const custom = variant === 'list' ? entry('Custom', [], [customSum]) : null;
  const group = h(
    'div',
    { class: variant === 'list' ? 'choices' : 'presets', role: 'radiogroup', 'aria-labelledby': labelledBy },
    ...presets.map((x) => x.label),
    sweet?.label ?? null,
    custom?.label ?? null,
  );
  k.onSync(() => {
    const s = k.st();
    const id = detectPreset(s);
    for (const { p, input } of presets) input.checked = p.id === id;
    if (!sweet || !custom) return;
    const ss = simpleSweetSpot(s, k.pf().sweetSpot);
    for (const { p, mark } of presets) if (mark) setText(mark, ss?.preset === p.id ? 'Your sweet spot' : '');
    const own = ss !== null && ss.preset === null;
    const onSweet = ss?.selected ?? false;
    sweet.label.hidden = !own;
    sweet.input.checked = onSweet;
    const sweetStop = ss && DETAIL_STOPS[ss.stop];
    if (own && sweetStop) {
      setText(sweetSize, sizeLine(sweetStop.mb));
      // In order of size among the presets (moved only when it changed, which keeps focus).
      const next = presets.find((x) => x.p.values.quality > sweetStop.quality)?.label ?? custom.label;
      if (sweet.label.nextSibling !== next) group.insertBefore(sweet.label, next);
    }
    custom.label.hidden = id !== 'custom' || onSweet;
    custom.input.checked = id === 'custom' && !onSweet;
    setText(customSum, describeEncoder(s));
  });
  return group;
}

/** "≈2.6 MB (31 % smaller than Balanced)"; the comparison (no-break spaces) wraps only as a whole. */
function sizeLine(mb: number): string {
  const vs = vsBalanced(mb);
  return vs ? `${sizeText(mb)} (${vs})` : sizeText(mb);
}

/** One line about active settings this level hides that slow conversion down, with a way to turn them off. */
export function hiddenNote(k: Kit): HTMLElement {
  const text = h('span');
  const off = h('button', { type: 'button', class: 'linkbtn' }, 'Turn off');
  off.addEventListener('click', () => {
    k.updS({ measure: 'off', targetSsimulacra2: null });
    // The note (and this button) disappears: keep keyboard focus nearby.
    k.focusLevel();
  });
  const el = h('p', { class: 'hidden-note' }, text, ' ', off);
  k.onSync(() => {
    const s = k.st();
    const t = s.targetSsimulacra2;
    el.hidden = t === null && s.measure === 'off';
    setText(
      text,
      t !== null
        ? `Target quality is on (SSIMULACRA2 ${t}): 5–10× slower.`
        : 'Measure fidelity (SSIMULACRA2 & PSNR) is on: it roughly triples conversion time (much more in Safari).',
    );
  });
  return el;
}

/** "Include GPS location", next to the photo-information choice (Simple, Photographer). */
function gpsToggle(k: Kit): HTMLElement {
  return k.toggle(
    'Include GPS location',
    () => k.st().metadata.location,
    (v) => k.updS({ metadata: { ...k.st().metadata, location: v } }),
    'Off: coordinates and place fields are removed.',
  );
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

  // Photography and Personal library differ in more than GPS but need no
  // note here; Minimal and custom combinations are named.
  const metaCustom = h('p', { class: 'hint' });
  k.onSync(() => {
    const id = detectMetadataPreset(k.st().metadata);
    metaCustom.hidden = id === 'photography' || id === 'personal';
    setText(
      metaCustom,
      id === 'minimal'
        ? 'Photo information: Minimal (see Photographer).'
        : 'Custom photo information (see Photographer).',
    );
  });
  const info = h(
    'section',
    { class: 'sec' },
    k.sectionHead('Photo information', 'metadata'),
    gpsToggle(k),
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
    h('div', { class: 'sec sec-actions' }, ...k.compareButtons(), h('p', { class: 'customize' }, customize, ' →')),
  );
}

// ------------------------------------------------------------ Photographer

function detailSection(k: Kit): HTMLElement {
  const dId = nextId('detail');
  const last = DETAIL_STOPS.length - 1;
  // Named by a heading, not a <label>: a click on a label would click the
  // range and choose the resting stop.
  const range = h('input', {
    type: 'range',
    min: 0,
    max: last,
    step: 1,
    class: 'range detail-range',
    // Not labelled by the heading: its text-transform would make it read in capitals.
    'aria-label': 'File size & detail',
  });
  // The tooltip sits on a wrapper: on the input it would become the slider's
  // description wherever aria-describedby is absent.
  const rangeWrap = h('div', null, range);
  // Moving the slider chooses a stop. While the settings are Custom it rests
  // on the nearest stop; clicking it or pressing Enter/Space takes that one.
  const choose = () => {
    const i = Number(range.value);
    if (detectStop(k.st()) !== i) k.setS(applyStop(k.st(), i));
  };
  range.addEventListener('input', choose);
  // A primary click on the resting thumb chooses it (no input event then).
  range.addEventListener('click', choose);
  range.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      choose();
    }
  });
  // Four lines: the stop, its typical size, the comparison with Balanced, the
  // preset's purpose. Quality and chroma only in the tooltip and the value text.
  const lines = [0, 1, 2, 3].map((i) => h('span', { class: 'hint-line', id: `${dId}-l${i}` }));
  const hint = h('p', { class: 'hint detail-hint', id: `${dId}-hint` }, ...lines.flatMap((l) => [l, ' ']));
  const show = (describedBy: string | null, ...texts: string[]) => {
    lines.forEach((l, i) => {
      setText(l, texts[i] ?? '');
    });
    // The value text has the rest; the description adds only what it lacks.
    if (describedBy) range.setAttribute('aria-describedby', describedBy);
    else range.removeAttribute('aria-describedby');
  };
  k.onSync(() => {
    const s = k.st();
    const at = detectStop(s);
    const i = at >= 0 ? at : nearestStop(s);
    if (range.value !== String(i)) range.value = String(i);
    range.classList.toggle('is-custom', at < 0);
    const stop = DETAIL_STOPS[at];
    if (stop) {
      // Typical sizes were measured with balanced effort and standard progressive.
      const mb = typicalMb(s);
      const vs = mb === null ? '' : vsBalanced(mb);
      const name =
        at === sweetSpotStop(k.pf().sweetSpot)
          ? `Your sweet spot · ${stopLabel(at)}`
          : stop.preset === 'balanced'
            ? 'Balanced (recommended)'
            : stop.name;
      rangeWrap.title = stopMeta(stop);
      range.setAttribute(
        'aria-valuetext',
        [
          name,
          `quality ${stop.quality}`,
          chromaLabel(resolveChroma('auto', stop.quality)),
          mb === null ? '' : `about ${mb.toFixed(1)} MB per 24 MP photo`,
          vs,
        ]
          .filter(Boolean)
          .join(', '),
      );
      const preset = PRESETS.find((p) => p.id === stop.preset);
      show(
        preset ? `${dId}-l3` : null,
        name,
        mb === null ? '' : `${sizeText(mb)} per 24 MP photo`,
        vs,
        preset?.summary ?? '',
      );
    } else {
      const custom = `Custom (${describeEncoder({ ...s, effort: 'balanced', progressive: 'standard' })})`;
      rangeWrap.title = custom;
      range.setAttribute('aria-valuetext', custom);
      show(hint.id, 'Custom (see Expert)', 'Move the slider to choose a stop.');
    }
  });
  return h(
    'section',
    { class: 'sec' },
    k.sectionHead('File size & detail', 'detail', null, `${dId}-head`),
    rangeWrap,
    // Seven ticks under the stops; only the three presets are labelled.
    h(
      'div',
      { class: 'stops', 'aria-hidden': 'true' },
      ...DETAIL_STOPS.map((d, i) => h('span', { class: 'stop', style: `--at:${i / last}` }, d.preset ? d.name : '')),
    ),
    hint,
  );
}

export function photographerView(k: Kit): HTMLElement {
  const speedCustom = h('p', { class: 'custom-line', 'aria-live': 'polite' });
  k.onSync(() => {
    const s = k.st();
    speedCustom.hidden = detectSpeed(s) !== 'custom';
    setText(speedCustom, `Custom (${describeSpeed(s)}, set under Expert)`);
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

  const infoHint = h('p', { class: 'hint hint-steady' });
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
    gpsToggle(k),
    gpsNeedsExifHint(k),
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
    h('div', { class: 'sec sec-actions' }, ...k.compareButtons()),
  );
}
