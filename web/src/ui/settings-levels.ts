/**
 * The Simple and Photographer levels of the settings sidebar (docs/ux.md),
 * plus Expert's shortcuts to the detail stops and the sweet-spot legend.
 * They show named choices over the same Settings as Expert: a level never
 * changes settings by itself, and settings it cannot express show as
 * "Custom" until the user picks something.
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
import { type Child, h, nextId, segFace, setAttr, setText } from './dom';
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
   * The comparison entry next to the quality choice: "Find your sweet spot…"
   * and, with `manual`, "Compare side by side…"; usable once a folder with
   * images is open, with the reason below while not.
   */
  compareEntry(manual: boolean): HTMLElement;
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
 * Simple's quality presets as a radio group: a list with purpose and size,
 * "Your sweet spot", and a Custom entry when nothing matches. Each radio is
 * named by the preset alone; the rest describes it.
 */
function presetRadios(k: Kit, labelledBy: string): HTMLElement {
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
    const face = h(
      'span',
      { class: 'choice-face' },
      h('span', { class: 'choice-name' }, h('span', { id: `${id}-n` }, title), ...tags),
      ...details.filter((d) => !tags.includes(d)),
    );
    return { input, label: h('label', { class: 'choice' }, input, face) };
  };
  const presets = PRESETS.map((p) => {
    // Presets are stops measured with their own effort and progressive mode.
    const mb = typicalMb(p.values) as number;
    const details = [h('span', { class: 'choice-size' }, sizeLine(mb)), h('span', { class: 'choice-sum' }, p.summary)];
    // Filled in when the remembered sweet spot equals this preset; empty (and not shown) otherwise.
    const mark = h('span', { class: 'choice-tag' });
    const recommended = p.id === 'balanced' ? h('span', { class: 'choice-tag' }, 'Recommended') : null;
    const tags = [recommended, mark].filter((t) => t !== null);
    return { p, mark, ...entry(p.name, tags, details, () => k.setS(applyPreset(k.st(), p.id))) };
  });
  // The stop "Find your sweet spot" remembered: a choice of its own unless it
  // is one of the presets, which then carries a tag.
  const sweetSize = h('span', { class: 'choice-size' });
  const sweetSum = h('span', { class: 'choice-sum' });
  const sweet = entry('Your sweet spot', [], [sweetSize, sweetSum], () => {
    // Like a preset: the stop at Optimized speed.
    const i = sweetSpotStop(k.pf().sweetSpot);
    if (i >= 0) k.setS(applySpeed(applyStop(k.st(), i), 'optimized'));
  });
  // Settings that match no choice: a further, checked entry; choosing it changes nothing.
  const customSum = h('span', { class: 'choice-sum' });
  const custom = entry('Custom', [], [customSum]);
  const group = h(
    'div',
    { class: 'choices', role: 'radiogroup', 'aria-labelledby': labelledBy },
    ...presets.map((x) => x.label),
    sweet.label,
    custom.label,
  );
  k.onSync(() => {
    const s = k.st();
    const id = detectPreset(s);
    for (const { p, input } of presets) input.checked = p.id === id;
    const ss = simpleSweetSpot(s, k.pf().sweetSpot);
    for (const { p, mark } of presets) setText(mark, ss?.preset === p.id ? 'Your sweet spot' : '');
    const own = ss !== null && ss.preset === null;
    const onSweet = ss?.selected ?? false;
    sweet.label.hidden = !own;
    sweet.input.checked = onSweet;
    const sweetStop = ss && DETAIL_STOPS[ss.stop];
    if (own && sweetStop) {
      setText(sweetSize, sizeLine(sweetStop.mb));
      const n = k.pf().sweetSpotPhotos ?? 1;
      setText(sweetSum, `Based on your visual preference on ${n === 1 ? 'one photo' : `${n} photos`}.`);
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

/**
 * "Your sweet spot: Q82" with the mark that shows it on Photographer's
 * scale and Expert's stops; hidden while none is remembered.
 */
function sweetSpotLegend(k: Kit): HTMLElement {
  const text = h('span');
  const el = h(
    'p',
    { class: 'sweet-legend', id: nextId('sweet') },
    h('span', { class: 'sweet-mark', 'aria-hidden': 'true' }),
    text,
  );
  k.onSync(() => {
    const i = sweetSpotStop(k.pf().sweetSpot);
    el.hidden = i < 0;
    setText(text, i < 0 ? '' : `Your sweet spot: ${stopLabel(i)}`);
  });
  return el;
}

/**
 * Expert: the seven detail stops as one row of radios, the scale of
 * Photographer's slider with the same names ("Balanced", "Q82"). Choosing
 * one applies the stop like the slider (quality, chroma auto, target off;
 * speed stays). One is checked only while the settings are on it.
 */
export function stopShortcuts(k: Kit): HTMLElement {
  const name = nextId('stop');
  const legend = sweetSpotLegend(k);
  const stops = DETAIL_STOPS.map((d, i) => {
    const input = h('input', { type: 'radio', name, class: 'sr-only' });
    input.addEventListener('change', () => {
      if (input.checked) k.setS(applyStop(k.st(), i));
    });
    const label = h('label', { class: 'seg-opt stop-opt', title: stopMeta(d) }, input, segFace(stopLabel(i)));
    return { input, label };
  });
  k.onSync(() => {
    const at = detectStop(k.st());
    const sweet = sweetSpotStop(k.pf().sweetSpot);
    stops.forEach(({ input, label }, i) => {
      input.checked = i === at;
      label.classList.toggle('is-sweet', i === sweet);
      setAttr(input, 'aria-describedby', i === sweet ? legend.id : null);
    });
  });
  return h(
    'div',
    { class: 'stop-shortcuts' },
    h(
      'div',
      { class: 'seg stop-seg', role: 'radiogroup', 'aria-label': 'File size & detail' },
      ...stops.map((x) => x.label),
    ),
    legend,
  );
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
    presetRadios(k, headId),
    h('p', { class: 'hint' }, 'Sizes: typical JPEG of a 24-megapixel photo.'),
    k.compareEntry(false),
  );

  // Photography (the default) needs no note. Anything else is named, and
  // what Personal library keeps beyond it, which matters before sharing.
  const metaCustom = h('p', { class: 'hint' });
  k.onSync(() => {
    const id = detectMetadataPreset(k.st().metadata);
    metaCustom.hidden = id === 'photography';
    setText(
      metaCustom,
      id === 'minimal'
        ? 'Photo information: Minimal (see Photographer).'
        : id === 'personal'
          ? 'Photo information: Personal library, which keeps camera serial numbers and names of people (see Photographer).'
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

  // A view change, usable during a batch like the level switch.
  const customize = h('button', { type: 'button', class: 'linkbtn', dataset: { unlocked: '' } }, 'Customize settings');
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
      h(
        'section',
        { class: 'sec' },
        k.sectionHead('Output', null),
        output,
        h('p', { class: 'customize' }, customize, ' →'),
      ),
    ),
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
  const ticks = DETAIL_STOPS.map((d, i) =>
    h('span', { class: 'stop', style: `--at:${i / last}` }, d.preset ? d.name : ''),
  );
  k.onSync(() => {
    const sweet = sweetSpotStop(k.pf().sweetSpot);
    ticks.forEach((t, i) => {
      t.classList.toggle('is-sweet', i === sweet);
    });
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
    h('div', { class: 'stops', 'aria-hidden': 'true' }, ...ticks),
    sweetSpotLegend(k),
    hint,
    k.compareEntry(true),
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
  );
}
