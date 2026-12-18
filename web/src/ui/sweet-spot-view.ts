/**
 * "Find your sweet spot" dialog: the blind A/B rounds of sweet-spot.ts per
 * photo, in the comparison view's viewer (compare-stage.ts), over up to
 * five photos of the folder (the calibration: each finished photo adds its
 * result; "Next photo" picks a spread, the photo list may pick any).
 *
 * Each round encodes both stops in the comparison worker, the smaller
 * first, sets it aside (`keep`, the `kept` layer) and then the larger (the
 * `jpeg` layer), so flipping draws without re-encoding. Which of them is A
 * is random. Nothing about the stops is shown until the reveal, which
 * remembers the calibration's recommendation as "Your sweet spot". Nothing
 * is written to the folder; "Use my sweet spot" hands the stop to the
 * settings panel.
 */

import { MAX_SWEET_SPOT_PHOTOS, type Settings } from '../settings/model';
import { detectSpeed, stopLabel } from '../settings/presets';
import { type CompareBackend, CompareClient } from '../worker/compare-client';
import { type ComparePhoto, createStage, radioGroup } from './compare-stage';
import { helpButton, openDialog } from './dialog';
import { h, nextId, setAttr, setText } from './dom';
import {
  type Answer,
  answer,
  coverageText,
  nextPhoto,
  type PhotoResult,
  preparingText,
  recommend,
  resultText,
  roundText,
  type SweetSpot,
  savings,
  savingsText,
  start,
  stopSettings,
} from './sweet-spot';

export interface SweetSpotDeps {
  /** The planned photos, in the plan's order (the first one is picked like the next ones). */
  photos: ComparePhoto[];
  /** How many photos the batch will write (skipped ones not counted), for the folder estimate. */
  toConvert: number;
  /** The settings panel's settings: everything of the encodes but the stop's quality (stopSettings). */
  settings: Settings;
  /** A photo was finished: remember the recommended stop, based on this many photos, as "Your sweet spot". */
  remember(stop: number, photos: number): void;
  /** "Use my sweet spot": choose this detail stop in the settings panel. */
  use(stop: number): void;
}

type Side = 'a' | 'b';
/**
 * The smaller stop of a pair is encoded first and set aside (`kept`), the
 * larger is the current encode (`jpeg`): a fixed order, so the progress bar
 * says nothing about which side is which.
 */
type Layer = 'kept' | 'jpeg';

export function openSweetSpot(deps: SweetSpotDeps): HTMLDialogElement {
  // Which side shows which stop (the e2e test stubs Math.random).
  const random = () => Math.random();
  const spawn = () => CompareClient.spawn();
  const count = deps.photos.length;
  let photo = nextPhoto(count, []) ?? 0;
  let spot: SweetSpot = start(random);
  /** JPEG sizes of this photo per stop encoded in its rounds. */
  let sizes: Record<number, number> = {};
  /** The finished photos of the calibration, by index in the plan. */
  const finished = new Map<number, PhotoResult>();
  const maxPhotos = Math.min(MAX_SWEET_SPOT_PHOTOS, count);
  let show: Side = 'a';
  /** Both encodes of the current round are in the worker. */
  let ready = false;
  /** B was shown in this round (A shows first): the answers unlock. */
  let seenB = false;
  /** Bumped per ready pair: what the layers' renders are valid for. */
  let pairGen = 0;
  let backend: CompareBackend = spawn();
  /** The worker may have lost its photo (a failure): the next run starts a fresh one. */
  let broken = false;
  /** The worker has the photo open. */
  let opened = false;
  /** Bumped by every new run: older runs stop at their next step. */
  let run = 0;
  let closed = false;

  // ------------------------------------------------------------ stage
  const stage = createStage<Layer>({
    layers: ['kept', 'jpeg'],
    label: 'A and B',
    hint: 'Drag or arrow keys: pan · F, 1, 2: fit, 100%, 200% · A, B: show A or B · Space: switch · double-click: 100% at that point',
    keyFor: (l) => (ready ? `${l}${pairGen}` : null),
    visible: () => [layerOf(show)],
    keepDetail: ['kept', 'jpeg'],
    render: (slot, req) => backend.render(slot, req),
    gain: () => 1,
    onLayout() {
      setText(stage.tagLeft, show.toUpperCase());
      stage.tagLeft.hidden = !ready;
      stage.el.dataset.show = show;
    },
    onRenderFailed(r) {
      // Renders of a pair that is being replaced may fail; only the current pair counts.
      if (!ready || closed) return;
      const message = `The view could not be drawn: ${r.message}`;
      // At the reveal the answers are given: say so, but don't encode round 2
      // again behind it; Redo this photo or another photo begins with a fresh worker.
      if (spot.result !== null) {
        broken = true;
        showError(message);
      } else fail(message);
    },
    onDrew() {
      // A later render at the reveal succeeded: the error is over.
      if (spot.result !== null) errorBox.hidden = true;
    },
  });
  stage.tagRight.hidden = true;

  // ------------------------------------------------------------ toolbar
  const photoId = nextId('ss-photo');
  const photoSelect = h(
    'select',
    { id: photoId, class: 'select mono cmp-photo-select' },
    ...deps.photos.map((p, i) => h('option', { value: String(i) }, p.label)),
  );
  photoSelect.value = String(photo);
  // Another photo restarts only its own rounds; finished photos stay in the calibration.
  photoSelect.addEventListener('change', () => openPhoto(Number(photoSelect.value)));
  const showGroup = radioGroup<Side>(
    'Show',
    [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ],
    () => show,
    (v) => setShow(v),
  );
  const toolbar = h(
    'div',
    { class: 'cmp-toolbar' },
    h('div', { class: 'cmp-group cmp-photo' }, h('label', { class: 'cmp-legend', for: photoId }, 'Photo'), photoSelect),
    showGroup.el,
    stage.zoomGroup,
  );

  // ------------------------------------------------------------ side panel
  const roundHead = h('h3', { class: 'label' });
  const status = h('p', { class: 'cmp-status', role: 'status', 'aria-live': 'polite' });
  const errorBox = h('p', { class: 'cmp-error', role: 'alert', hidden: true });
  const retryBtn = h('button', { type: 'button', class: 'btn btn-small', hidden: true }, 'Try again');
  retryBtn.addEventListener('click', () => void prepare());
  const answers: { value: Answer; label: string }[] = [
    { value: 'a', label: 'Prefer A' },
    { value: 'same', label: 'No visible difference' },
    { value: 'b', label: 'Prefer B' },
  ];
  const answerBtns = answers.map(({ value, label }) => {
    const b = h('button', { type: 'button', class: 'btn', dataset: { answer: value } }, label);
    b.addEventListener('click', () => choose(value));
    return b;
  });
  const roundView = h(
    'div',
    { class: 'ss-round' },
    h('div', { class: 'sec-head' }, roundHead, helpButton('sweet-spot', 'Find your sweet spot')),
    h(
      'p',
      null,
      'Start at the size you normally view your photos. Switch between A and B. If you’re unsure, zoom in on faces, textures or fine details.',
    ),
    h('div', { class: 'ss-answers', role: 'group', 'aria-label': 'Your answer' }, ...answerBtns),
    h(
      'p',
      { class: 'cmp-note' },
      'A and B are two settings in random order. Nothing about them is shown until the end. Keys: A and B show one, Space switches.',
    ),
  );

  const resultHead = h('h3', { class: 'label', tabindex: '-1' }, 'Your sweet spot');
  const resultName = h('p', { class: 'ss-result-name', dataset: { result: 'name' } });
  const coverage = h('p', { class: 'ss-coverage', dataset: { result: 'coverage' } });
  const resultSize = h('p', { class: 'ss-result-size', dataset: { result: 'size' } });
  const savingsFolder = h('p', { class: 'ss-result-size', dataset: { result: 'folder' } });
  const saved = h('p', { class: 'ss-saved' });
  const roundList = h('ul', { class: 'ss-rounds' });
  const photoResult = h('p', { class: 'ss-result-size' });
  const answersDetail = h(
    'details',
    { class: 'sec-details ss-answers-detail' },
    h('summary', null, 'How you answered on this photo'),
    roundList,
    photoResult,
  );
  const tip = h(
    'p',
    { class: 'cmp-note' },
    '3 to 5 different photos make it reliable: portraits, foliage, night scenes, fine detail.',
  );
  const nextBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Next photo');
  const useBtn = h('button', { type: 'button', class: 'btn' }, 'Use my sweet spot');
  const againBtn = h('button', { type: 'button', class: 'btn' }, 'Redo this photo');
  const closeBtn = h('button', { type: 'button', class: 'btn btn-quiet' }, 'Close');
  /** The recommendation over the finished photos, or null before the first. */
  const recommendation = () => (finished.size === 0 ? null : recommend([...finished.values()].map((p) => p.result)));
  nextBtn.addEventListener('click', () => {
    const next = nextPhoto(count, [...finished.keys()]);
    if (next !== null) openPhoto(next);
  });
  useBtn.addEventListener('click', () => {
    const rec = recommendation();
    if (!rec) return;
    deps.use(rec.stop);
    dlg.close();
  });
  // This photo's result leaves the calibration; its rounds start again. (A new calibration: close and reopen.)
  againBtn.addEventListener('click', () => {
    finished.delete(photo);
    // The remaining photos' recommendation is remembered; with none left, the stored one stays.
    const rec = recommendation();
    if (rec) deps.remember(rec.stop, finished.size);
    restart();
  });
  closeBtn.addEventListener('click', () => dlg.close());
  const reveal = h(
    'section',
    { class: 'ss-reveal', hidden: true },
    h('div', { class: 'ss-calib' }, resultHead, resultName, coverage, resultSize, savingsFolder, saved),
    answersDetail,
    tip,
    h('div', { class: 'cmp-actions' }, nextBtn, useBtn, againBtn, closeBtn),
  );

  const aside = h(
    'div',
    { class: 'cmp-side' },
    h('p', { class: 'ss-promise' }, 'The smallest JPEG you’d be happy to keep.'),
    roundView,
    reveal,
    status,
    errorBox,
    retryBtn,
    h('p', { class: 'cmp-note' }, 'This view reads the photo and writes nothing to the folder.'),
  );

  const main = h('div', { class: 'cmp-main' }, toolbar, stage.el, stage.hint, stage.announce);
  const dlg = openDialog({
    title: 'Find your sweet spot',
    className: 'dlg-compare',
    body: [h('div', { class: 'cmp' }, main, aside)],
  });

  // ------------------------------------------------------------ flow
  function sync(): void {
    const n = spot.rounds.length;
    const done = spot.result !== null;
    dlg.dataset.state = done ? 'result' : ready ? 'ready' : errorBox.hidden ? 'preparing' : 'error';
    dlg.dataset.round = String(n);
    setText(roundHead, `Round ${n} of 2`);
    roundView.hidden = done;
    reveal.hidden = !done;
    // At the reveal the status line only announces (the reveal shows the same).
    status.classList.toggle('sr-only', done);
    for (const b of answerBtns) b.disabled = !ready || !seenB;
    for (const input of showGroup.inputs) input.disabled = !ready;
    // Up to five photos: once they are finished, the list offers only those (choosing one redoes it).
    const full = finished.size >= MAX_SWEET_SPOT_PHOTOS;
    for (const o of photoSelect.options) o.disabled = full && !finished.has(Number(o.value));
    showGroup.sync();
    stage.refresh();
  }

  function showError(message: string): void {
    errorBox.hidden = false;
    setText(errorBox, message);
  }

  function fail(message: string): void {
    ready = false;
    showError(message);
    retryBtn.hidden = false;
    setText(status, '');
    stage.setBusy(null);
    broken = true;
    sync();
    keepFocus();
  }

  /** The layer showing `side` in the current round. */
  function layerOf(side: Side): Layer {
    const r = spot.rounds[spot.rounds.length - 1];
    const pairIndex = side === 'a' ? r?.a : 1 - (r?.a ?? 0);
    return pairIndex === 0 ? 'kept' : 'jpeg';
  }

  /** Open the photo if needed, then encode the smaller stop, set it aside, encode the larger. */
  async function prepare(): Promise<void> {
    const n = ++run;
    const stale = () => n !== run || closed;
    const r = spot.rounds[spot.rounds.length - 1];
    if (!r) return;
    if (broken) {
      // It may have crashed and lost the photo and the encodes.
      backend.terminate();
      backend = spawn();
      opened = false;
      broken = false;
    }
    ready = false;
    seenB = false;
    errorBox.hidden = true;
    retryBtn.hidden = true;
    stage.forgetAll();
    // Each round starts at Fit: the size the photographer normally views at.
    stage.resetView();
    // Which photo of the calibration (a redone one keeps its place), and whose speed when not the default.
    setText(status, preparingText(spot.rounds.length, detectSpeed(deps.settings) !== 'optimized'));
    stage.setBusy(0);
    sync();
    keepFocus();
    const p = deps.photos[photo];
    if (!p) return;
    if (!opened) {
      setAttr(stage.el, 'aria-label', `A and B of ${p.label}`);
      let file: File;
      try {
        file = await p.file();
      } catch (e) {
        if (!stale()) fail(`The photo could not be read: ${String((e as Error)?.message ?? e)}`);
        return;
      }
      if (stale()) return;
      const o = await backend.open(file, deps.settings.color);
      if (stale() || (!o.ok && o.cancelled)) return;
      if (!o.ok) return fail(o.message);
      opened = true;
      stage.setImage({ w: o.value.width, h: o.value.height });
    }
    for (const [k, stop] of r.pair.entries()) {
      if (k === 1) {
        const kept = await backend.keep();
        if (stale() || (!kept.ok && kept.cancelled)) return;
        if (!kept.ok) return fail(kept.message);
      }
      const e = await backend.encode(stopSettings(deps.settings, stop), (st, f) => {
        if (!stale()) stage.setBusy((k + (st < 2 ? 0 : st === 2 ? 0.9 * f : 0.9 + 0.1 * f)) / 2);
      });
      if (stale() || (!e.ok && e.cancelled)) return;
      if (!e.ok) return fail(e.message);
      sizes[stop] = e.value.report.output.bytes;
    }
    ready = true;
    pairGen += 1;
    show = 'a';
    stage.setBusy(null);
    // The answers are locked until B was shown; the status says so once (no second live region).
    setText(
      status,
      `Round ${spot.rounds.length}: A and B are ready. Showing A; you can answer once you have seen both.`,
    );
    sync();
  }

  /**
   * The control that had focus (an answer, the Show radios, Redo this photo, Try
   * again) is now disabled or hidden: move focus to the stage, so the A and
   * B keys keep working and Tab continues from there.
   */
  function keepFocus(): void {
    const a = document.activeElement;
    const lost =
      !(a instanceof HTMLElement) ||
      !dlg.contains(a) ||
      ((a instanceof HTMLButtonElement || a instanceof HTMLInputElement) && a.disabled) ||
      a.offsetParent === null;
    if (lost && !closed) stage.el.focus();
  }

  function setShow(side: Side): void {
    if (!ready) return;
    show = side;
    const unlock = side === 'b' && !seenB;
    if (side === 'b') seenB = true;
    // During a round the status line says what shows (and when the answers
    // unlock); at the reveal the stage's own announcement does.
    const label = side.toUpperCase();
    if (spot.result !== null) setText(stage.announce, `Showing ${label}`);
    else setText(status, `Round ${spot.rounds.length}: showing ${label}.${unlock ? ' You can answer now.' : ''}`);
    sync();
  }

  function choose(a: Answer): void {
    if (!ready || !seenB) return;
    spot = answer(spot, a, random);
    if (spot.result === null) {
      void prepare();
      return;
    }
    showResult(spot.result);
  }

  /** This photo is finished: add it to the calibration and show the recommendation over all finished photos. */
  function showResult(result: number): void {
    finished.set(photo, { result, bytes: { ...sizes } });
    const photos = [...finished.values()];
    const n = photos.length;
    const rec = recommendation() ?? recommend([result]); // never null: this photo was just added
    deps.remember(rec.stop, n);
    const t = resultText(rec.stop, stopSettings(deps.settings, rec.stop));
    answersDetail.open = false;
    const cover = coverageText(rec, n, maxPhotos);
    const sv = savingsText(savings(photos, rec.stop, deps.toConvert), n);
    setText(resultName, `${t.name} · ${t.detail}`);
    setText(coverage, cover);
    // Measured on these photos first; the typical size only where it was measured (resultText).
    const size = [sv.vs, t.size].filter(Boolean).join(' · ');
    setText(resultSize, size);
    resultSize.hidden = !size;
    setText(savingsFolder, sv.folder);
    savingsFolder.hidden = !sv.folder;
    setText(saved, t.saved);
    roundList.replaceChildren(
      ...spot.rounds.map((r, i) => h('li', null, roundText(i + 1, r, [sizes[r.pair[0]] ?? 0, sizes[r.pair[1]] ?? 0]))),
    );
    setText(photoResult, `On this photo alone: ${stopLabel(result)}.`);
    photoResult.hidden = n === 1; // the recommendation then is this photo's result
    tip.hidden = n >= 3 || count < 3;
    // Fewer finished photos than the folder has: there is always another one.
    const more = n < maxPhotos;
    nextBtn.hidden = !more;
    // One primary action: Next photo while there is one, then Use my sweet spot.
    useBtn.classList.toggle('btn-primary', !more);
    // Announced once per photo (the polite status line, visually hidden at the reveal).
    setText(status, `Your sweet spot: ${t.name}. ${cover}`);
    sync();
    resultHead.focus();
  }

  /** Switch to photo `i` (from the list or Next photo); it starts centred at Fit, like Compare. */
  function openPhoto(i: number): void {
    photo = i;
    photoSelect.value = String(i);
    opened = false;
    stage.setImage(null);
    restart();
  }

  /** Begin this photo's rounds again; the finished photos stay. */
  function restart(): void {
    spot = start(random);
    sizes = {};
    show = 'a';
    void prepare();
  }

  // A and B anywhere in the dialog but the photo list; Space only on the
  // stage and the dialog's background (controls, links and the folded
  // answers keep their own Space).
  dlg.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !ready) return;
    const target = e.target as HTMLElement;
    if (target.closest('select')) return;
    const k = e.key.toLowerCase();
    if (k === 'a' || k === 'b') setShow(k);
    else if (e.key === ' ' && !target.closest('button, input, select, textarea, summary, a')) {
      setShow(show === 'a' ? 'b' : 'a');
    } else return;
    e.preventDefault();
  });

  dlg.addEventListener('close', () => {
    closed = true;
    backend.terminate();
    stage.destroy();
  });

  void prepare();
  return dlg;
}
