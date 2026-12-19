/**
 * Main column: drop zone → plan → progress → summary, depending on the
 * batch phase. Each phase builds its DOM once and updates numbers in place.
 */

import type { BatchController, Phase, Stats } from '../batch/controller';
import { itemProgress } from '../batch/controller';
import type { Capabilities } from '../capabilities';
import type { Editor, Level } from '../settings/model';
import { STAGE_LABELS, STAGES } from '../worker/protocol';
import { openHelp } from './dialog';
import { type Child, h, nextId, replace, setAttr, setText } from './dom';
import { editorSelect, openExportGuide, presetLink, UNIVERSAL_ADVICE } from './export-guide';
import { feedbackLink, siteLink } from './feedback-view';
import * as fmt from './format';
import { frontierFigure } from './logo';
import { existingJpegsPlace } from './settings-levels';

export interface BatchViewDeps {
  ctrl: BatchController;
  caps: Capabilities;
  /** The browser cannot run the encoder (no WebAssembly SIMD, WebAssembly or workers). */
  unsupported: boolean;
  chooseFolder(): void;
  /** Called synchronously from the drop event. */
  handleDrop(dt: DataTransfer): void;
  start(): void;
  /** Re-scan the folder into a new plan (the user starts it explicitly). */
  checkAgain(): void;
  /** Continue a cancelled run with its original plan and settings. */
  continueRun(): void;
  settingsSummary(): string;
  /** The settings level, which also decides how much of the result is shown. */
  level(): Level;
  /** The editor whose export guide the landing page offers. */
  editor(): Editor;
  setEditor(e: Editor): void;
  /** For the hidden fallback folder input. */
  fallbackInput: HTMLInputElement | null;
  /** The invitation to find the sweet spot, under the plan while it is ready. */
  invite: {
    /** Not dismissed, no sweet spot remembered yet. */
    show(): boolean;
    open(): void;
    /** "No thanks": never shown again. */
    dismiss(): void;
  };
  /** The planned desktop app, after a successful batch until "No thanks". */
  desktopNote: {
    show(): boolean;
    dismiss(): void;
  };
  /** The voluntary feedback form (a link the user clicks). */
  feedbackUrl(): string;
  /** Show the diagnostics report (read before anything is copied). */
  showDiagnostics(): void;
}

export interface BatchView {
  el: HTMLElement;
  render(): void;
  /** Polite live region for status announcements. */
  announce(text: string): void;
}

interface PhaseView {
  el: HTMLElement;
  update(stats: Stats): void;
}

function folderLabel(name: string): string {
  return `${name}/`;
}

/** Simple and Photographer: what was made (the ✓ is decoration). */
function briefHeadline(st: Stats, cancelled: boolean, downloads: boolean): Child[] {
  const unit = downloads ? 'JPEG' : 'photo';
  const made = downloads ? 'offered for download' : 'converted';
  if (cancelled) return [`Cancelled. ${fmt.plural(st.done, unit)} ${made}.`];
  if (st.done === 0 && st.failed === 0) return ['Nothing to convert.'];
  if (st.done === 0) return [`No ${unit}s ${made}.`];
  return [h('span', { 'aria-hidden': 'true' }, '✓ '), `${fmt.plural(st.done, unit)} ${made}.`];
}

/** Expert: the headline with the time. */
function fullHeadline(st: Stats, cancelled: boolean, downloads: boolean): string {
  const took = st.elapsedMs ? ` in ${fmt.duration(st.elapsedMs / 1000)}` : '';
  if (cancelled) return `Cancelled. ${fmt.plural(st.done, 'JPEG')} ${downloads ? 'offered for download' : 'written'}.`;
  if (st.done === 0 && st.failed === 0) return 'Nothing to convert.';
  return downloads
    ? `Offered ${fmt.plural(st.done, 'JPEG')} for download${took}.`
    : `Converted ${fmt.plural(st.done, 'photo')}${took}.`;
}

export function batchView(deps: BatchViewDeps): BatchView {
  const { ctrl } = deps;
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite', role: 'status' });
  const alert = h('div', { class: 'sr-only', 'aria-live': 'assertive', role: 'alert' });
  const notice = h('div', { class: 'notice', hidden: true, role: 'status', 'aria-live': 'polite' });
  const slot = h('div', { class: 'phase-slot' });
  const el = h('div', { class: 'batch' }, notice, slot, live, alert);
  let current: { key: string; view: PhaseView } | null = null;
  let lastFailed = 0;

  function announce(text: string): void {
    live.textContent = '';
    // A separate task so repeated identical messages are announced again.
    setTimeout(() => {
      live.textContent = text;
    }, 30);
  }

  // ------------------------------------------------------------ empty/drop
  function dropView(scanning: boolean): PhaseView {
    const btn = h('button', { type: 'button', class: 'btn btn-primary btn-large' }, 'Choose folder…');
    btn.addEventListener('click', () => deps.chooseFolder());
    const zone = h(
      'section',
      { class: `drop${scanning ? ' is-busy' : ''}`, 'aria-label': 'Choose a folder' },
      h('p', { class: 'drop-kicker label' }, scanning ? 'Reading folder' : 'Step 1'),
      h('h1', { class: 'drop-title' }, scanning ? 'Reading the folder…' : 'Drop a folder of photos here'),
      h(
        'p',
        { class: 'drop-sub' },
        deps.caps.directoryPicker
          ? '16-bit TIFF exports from your photo editor (8-bit TIFF and PNG work too) become perceptually optimized JPEGs, written next to the originals.'
          : '16-bit TIFF exports from your photo editor (8-bit TIFF and PNG work too) become perceptually optimized JPEGs, downloaded one by one in this browser.',
        // The signature feature, before a folder makes it available.
        // Not where it can never run.
        scanning || deps.unsupported
          ? null
          : ' Not sure how much quality you need? A two-minute blind test on your own photos shows you. Choose a folder to start it.',
      ),
      scanning ? h('div', { class: 'drop-busy', 'aria-hidden': 'true' }) : h('div', { class: 'drop-actions' }, btn),
      h(
        'p',
        { class: 'drop-privacy' },
        h('strong', null, 'Your photos never leave this device:'),
        ' everything runs in your browser, nothing is uploaded.',
      ),
      frontierFigure(),
    );
    let depth = 0;
    zone.addEventListener('dragenter', (e) => {
      e.preventDefault();
      depth += 1;
      zone.classList.add('is-over');
    });
    zone.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) zone.classList.remove('is-over');
    });
    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      // One handler per drop: the window-level fallback must not see it too.
      e.stopPropagation();
      depth = 0;
      zone.classList.remove('is-over');
      if (e.dataTransfer && !scanning) deps.handleDrop(e.dataTransfer);
    });

    const editor = editorSection();
    const el = h('div', { class: 'phase phase-empty' }, zone, editor.el);
    return { el, update: editor.sync };
  }

  /** The landing's editor choice; the preset only exists for Lightroom Classic. */
  function editorSection(): { el: HTMLElement; sync(): void } {
    // setEditor re-renders, and update() then syncs this section.
    const field = editorSelect(deps.editor, deps.setEditor, 'Your photo editor', false);
    const instructions = h(
      'button',
      { type: 'button', class: 'linkbtn', 'aria-haspopup': 'dialog' },
      'Show detailed instructions',
    );
    instructions.addEventListener('click', () => openExportGuide(deps.editor(), deps.level(), deps.setEditor));
    // Hidden by visibility, not removed: switching editors never moves the page.
    const preset = presetLink('Download export preset');
    function sync(): void {
      field.sync();
      preset.classList.toggle('is-off', deps.editor() !== 'lightroomClassic');
    }
    sync();
    const el = h(
      'section',
      { class: 'panel editors', 'aria-labelledby': 'editors-h' },
      h(
        'div',
        { class: 'editors-head' },
        h('h2', { class: 'editors-title', id: 'editors-h' }, 'Exporting from your editor'),
        field.el,
      ),
      h('p', { class: 'muted' }, UNIVERSAL_ADVICE),
      h('p', { class: 'editors-actions' }, instructions, preset),
    );
    return { el, sync };
  }

  // ------------------------------------------------------------ plan
  function folderHead(kicker: string, extra?: HTMLElement): HTMLElement {
    const name = ctrl.adapter?.displayName ?? '';
    return h(
      'div',
      { class: 'folder-head' },
      h(
        'div',
        null,
        h('p', { class: 'label' }, kicker),
        h('p', { class: 'folder-name mono', title: name }, folderLabel(name)),
      ),
      extra ?? null,
    );
  }

  function destination(): HTMLElement {
    const a = ctrl.adapter;
    if (!a) return h('p');
    if (a.writesInPlace) {
      return h(
        'p',
        { class: 'dest' },
        'JPEGs will be written into ',
        h('span', { class: 'mono strong' }, folderLabel(a.displayName)),
        ' next to the originals. Originals are never modified.',
      );
    }
    return h(
      'p',
      { class: 'dest' },
      'This browser cannot write into folders, so each JPEG is ',
      h('strong', null, 'offered as a download'),
      ' in turn. Your browser decides where it is saved and may ask first. Originals are never modified. Chrome and Edge write directly into the folder instead.',
    );
  }

  function planView(): PhaseView {
    const s = ctrl.summary;
    const changeBtn = h('button', { type: 'button', class: 'btn btn-quiet' }, 'Choose another folder');
    changeBtn.addEventListener('click', () => deps.chooseFolder());
    // Downloads overwrite nothing on disk, so only in-place writes warn.
    const replacing = ctrl.adapter?.writesInPlace ? (s?.replacing ?? 0) : 0;
    const startLabel = replacing > 0 ? `Replace ${fmt.plural(replacing, 'JPEG')} and start` : 'Start';
    const startBtn = h('button', { type: 'button', class: 'btn btn-primary btn-large', id: 'start' }, startLabel);
    if (replacing > 0) startBtn.classList.add('btn-danger');
    startBtn.addEventListener('click', () => deps.start());
    const invite = inviteCard(startBtn);
    const facts: HTMLElement[] = [];
    const fact = (n: number | string, label: string, cls = '') =>
      h(
        'div',
        { class: `fact ${cls}` },
        h('span', { class: 'fact-n mono' }, String(n)),
        h('span', { class: 'fact-l' }, label),
      );
    if (s) {
      facts.push(
        fact(fmt.count(s.toConvert), s.toConvert === 1 ? 'image to convert' : 'images to convert', 'fact-main'),
      );
      if (s.alreadyConverted) facts.push(fact(fmt.count(s.alreadyConverted), 'already converted → skipped'));
      if (s.replacing) facts.push(fact(fmt.count(s.replacing), 'existing JPEGs replaced', 'fact-warn'));
      if (s.emptyLeftovers) {
        facts.push(fact(fmt.count(s.emptyLeftovers), 'empty leftover JPEGs → will be replaced', 'fact-warn'));
      }
      if (s.renamed) facts.push(fact(fmt.count(s.renamed), 'renamed to avoid a name collision'));
      facts.push(fact(fmt.bytes(s.totalInputBytes), 'to read'));
      if (s.directories > 1) facts.push(fact(fmt.count(s.directories), 'folders'));
    }
    const nothing = s && s.toConvert === 0;
    // Everything was skipped (only Skip skips): keep Start visible, disabled, and point to Replace.
    const allSkipped = !!s && s.toConvert === 0 && s.alreadyConverted > 0;
    const settingsLine = h('p', { class: 'settings-line mono' });
    // Updated with the level (Simple does not show the existing-JPEGs choice).
    const emptyText = h('span');
    const el = h(
      'section',
      { class: 'phase panel plan', 'aria-labelledby': 'plan-h' },
      h('h1', { class: 'sr-only', id: 'plan-h' }, 'Plan'),
      folderHead('Folder', changeBtn),
      destination(),
      h('div', { class: 'facts' }, ...facts),
      nothing
        ? h(
            'p',
            { class: 'plan-empty' },
            allSkipped
              ? emptyText
              : 'No TIFF or PNG files in this folder. Choose the folder you exported to from your photo editor.',
          )
        : null,
      h('div', { class: 'plan-actions' }, nothing && !allSkipped ? null : startBtn, settingsLine),
      invite?.el ?? null,
    );
    // Disabled before the first render moves focus to the first enabled button.
    if (nothing) startBtn.disabled = true;
    return {
      el,
      update() {
        setText(settingsLine, deps.settingsSummary());
        setText(
          emptyText,
          `Every source image in this folder already has its JPEG. To convert them again, choose Replace ${existingJpegsPlace(deps.level())} in the settings.`,
        );
        const starting = ctrl.phase === 'starting';
        // A rescan for changed options is replacing this plan.
        const replanning = ctrl.phase === 'scanning';
        setAttr(el, 'aria-busy', replanning ? 'true' : null);
        startBtn.disabled = !!nothing || starting || replanning;
        changeBtn.disabled = starting;
        invite?.update(ctrl.phase === 'ready' || replanning, replanning);
        setText(startBtn, starting ? 'Starting…' : startLabel);
      },
    };
  }

  /**
   * "Not sure which quality?": an inline, dismissible invitation under the
   * plan's actions. Never in the way of Start, which keeps the focus.
   */
  function inviteCard(
    startBtn: HTMLButtonElement,
  ): { el: HTMLElement; update(ready: boolean, replanning: boolean): void } | null {
    const inv = deps.invite;
    if (ctrl.items.length === 0) return null;
    const textId = nextId('invite');
    const open = h(
      'button',
      { type: 'button', class: 'btn btn-small', 'aria-haspopup': 'dialog' },
      'Find your sweet spot…',
    );
    // While the plan is replaced it shows as unavailable (aria-disabled, like the
    // sidebar's entries, so it keeps its focus); opening checks that itself.
    open.addEventListener('click', () => inv.open());
    const noThanks = h('button', { type: 'button', class: 'btn btn-quiet btn-small' }, 'No thanks');
    const el = h(
      'div',
      { class: 'invite', role: 'group', 'aria-labelledby': textId },
      h(
        'p',
        null,
        h('strong', { id: textId }, 'Not sure which quality?'),
        ' Find your sweet spot on one of these photos. It takes about two minutes.',
      ),
      h('div', { class: 'btn-row' }, open, noThanks),
    );
    noThanks.addEventListener('click', () => {
      inv.dismiss();
      el.hidden = true;
      // The card is gone: keep keyboard users at the plan's main action.
      if (!startBtn.disabled && startBtn.isConnected) startBtn.focus();
      else document.getElementById('main')?.focus();
    });
    return {
      el,
      update(ready, replanning) {
        el.hidden = !ready || !inv.show();
        setAttr(open, 'aria-disabled', replanning ? 'true' : null);
      },
    };
  }

  // ------------------------------------------------------------ progress
  function progressView(): PhaseView {
    const pauseBtn = h('button', { type: 'button', class: 'btn' }, 'Pause');
    const cancelBtn = h('button', { type: 'button', class: 'btn btn-danger' }, 'Cancel');
    pauseBtn.addEventListener('click', () => {
      if (ctrl.phase === 'running') ctrl.pause();
      else if (ctrl.phase === 'paused') void ctrl.resume();
    });
    cancelBtn.addEventListener('click', () => void ctrl.cancel());

    const title = h('p', { class: 'label' });
    const bar = h('div', { class: 'bar-fill' });
    const barWrap = h(
      'div',
      {
        class: 'bar',
        role: 'progressbar',
        'aria-label': 'Batch progress',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
      },
      bar,
    );
    const pct = h('span', { class: 'pct mono' });
    const counts = h('p', { class: 'counts mono' });
    const eta = h('span', { class: 'eta mono' });
    const stat = (label: string) => {
      const v = h('span', { class: 'stat-v mono' });
      return { el: h('div', { class: 'stat' }, h('span', { class: 'stat-l label' }, label), v), v };
    };
    const thr = stat('Throughput');
    const thrSub = h('span', { class: 'stat-sub mono' });
    thr.el.append(thrSub);
    const size = stat('Source → JPEG');
    const quality = stat('Avg. SSIMULACRA2');
    const elapsed = stat('Elapsed');
    const activeList = h('ul', { class: 'active-list', 'aria-label': 'Converting now' });
    const pausedBox = h('div', { class: 'paused-box', hidden: true });
    const el = h(
      'section',
      { class: 'phase panel progress', 'aria-labelledby': 'prog-h' },
      h('h1', { class: 'sr-only', id: 'prog-h' }, 'Progress'),
      folderHead('', h('div', { class: 'btn-row' }, pauseBtn, cancelBtn)),
      pausedBox,
      h('div', { class: 'bar-row' }, barWrap, pct),
      h('div', { class: 'count-row' }, counts, eta),
      h('div', { class: 'stats' }, thr.el, size.el, quality.el, elapsed.el),
      activeList,
    );
    (el.querySelector('.folder-head .label') as HTMLElement).replaceWith(title);
    let pausedKey = '';

    return {
      el,
      update(st: Stats) {
        const phase = ctrl.phase;
        setText(title, phase === 'paused' ? 'Paused' : phase === 'cancelling' ? 'Cancelling…' : 'Converting');
        setText(pauseBtn, phase === 'paused' ? 'Resume' : 'Pause');
        pauseBtn.classList.toggle('btn-primary', phase === 'paused');
        pauseBtn.disabled = phase === 'cancelling' || (phase === 'paused' && ctrl.pauseReason === 'permission');
        cancelBtn.disabled = phase === 'cancelling';
        const p = Math.round(st.progress * 1000) / 10;
        bar.style.transform = `scaleX(${st.progress})`;
        setAttr(barWrap, 'aria-valuenow', String(Math.round(st.progress * 100)));
        setAttr(
          barWrap,
          'aria-valuetext',
          `${Math.round(st.progress * 100)}%, ${st.done} files converted, ${st.remaining} remaining`,
        );
        setText(pct, `${p.toFixed(1)}%`);
        const parts = [`${fmt.count(st.done)} done`, `${fmt.count(st.remaining)} remaining`];
        if (st.failed) parts.push(`${fmt.count(st.failed)} failed`);
        if (st.skipped) parts.push(`${fmt.count(st.skipped)} skipped`);
        setText(counts, parts.join(' · '));
        setText(eta, phase === 'running' ? `ETA ${fmt.duration(st.etaSeconds)}` : '');
        setText(thr.v, st.mpPerSecond === null ? '—' : `${fmt.fixed(st.mpPerSecond, 1)} MP/s`);
        setText(thrSub, st.filesPerMinute === null ? '' : `${fmt.fixed(st.filesPerMinute, 0)} files/min`);
        setText(size.v, st.done ? `${fmt.bytes(st.inputBytesDone)} → ${fmt.bytes(st.outputBytesDone)}` : '—');
        setText(quality.v, st.avgSsimulacra2 === null ? 'off' : fmt.fixed(st.avgSsimulacra2, 1));
        quality.el.hidden = st.avgSsimulacra2 === null;
        setText(elapsed.v, fmt.duration(st.elapsedMs / 1000));

        // Paused banner (permission / disk full need an action).
        const key = `${phase}|${ctrl.pauseReason}`;
        if (key !== pausedKey) {
          pausedKey = key;
          const hadFocus = el.contains(document.activeElement) || document.activeElement === document.body;
          if (phase === 'paused' && ctrl.pauseReason === 'permission') {
            const grant = h('button', { type: 'button', class: 'btn btn-primary' }, 'Grant access again');
            grant.addEventListener('click', () => {
              void ctrl.resume().then(() => {
                if (ctrl.phase === 'running') pauseBtn.focus();
              });
            });
            queueMicrotask(() => {
              if (hadFocus) grant.focus();
            });
            announce('Paused: access to the folder was lost. Use Grant access again to continue.');
            replace(
              pausedBox,
              h(
                'p',
                null,
                h('strong', null, 'Access to the folder was lost. '),
                'The browser revoked write permission (this happens after a while or when the folder was changed). Files in progress were put back in the queue.',
              ),
              grant,
            );
            pausedBox.hidden = false;
            pausedBox.className = 'paused-box is-error';
          } else if (phase === 'paused' && ctrl.pauseReason === 'disk-full') {
            announce('Paused: the disk is full. Free some space, then resume.');
            replace(
              pausedBox,
              h(
                'p',
                null,
                h('strong', null, 'The disk is full. '),
                'Free some space on the drive with the folder, then press Resume. Files in progress were put back in the queue.',
              ),
            );
            pausedBox.hidden = false;
            pausedBox.className = 'paused-box is-error';
          } else if (phase === 'paused') {
            announce('Paused.');
            replace(
              pausedBox,
              h('p', null, 'Paused. Files that were already converting finish; nothing new starts until you resume.'),
            );
            pausedBox.hidden = false;
            pausedBox.className = 'paused-box';
          } else {
            pausedBox.hidden = true;
          }
        }

        // Files in progress.
        const active = ctrl.items.filter(
          (i) => i.status === 'reading' || i.status === 'converting' || i.status === 'writing',
        );
        const rows = active.slice(0, 16).map((i) => {
          const stage =
            i.status === 'converting' && i.stage >= 0
              ? STAGE_LABELS[STAGES[i.stage] ?? 'encode']
              : i.status === 'reading'
                ? 'Reading'
                : 'Writing';
          return {
            id: i.id,
            name: i.dir.length ? `${i.dir.join('/')}/${i.input}` : i.input,
            stage,
            p: itemProgress(i),
          };
        });
        syncActive(activeList, rows);
      },
    };
  }

  function syncActive(list: HTMLElement, rows: { id: number; name: string; stage: string; p: number }[]): void {
    const existing = new Map<string, HTMLElement>();
    for (const li of [...list.children] as HTMLElement[]) existing.set(li.dataset.id ?? '', li);
    const keep = new Set<string>();
    for (const r of rows) {
      const k = String(r.id);
      keep.add(k);
      let li = existing.get(k);
      if (!li) {
        li = h(
          'li',
          { class: 'active-item', dataset: { id: k } },
          h('span', { class: 'ai-name mono' }),
          h('span', { class: 'ai-stage mono' }),
          h('span', { class: 'ai-bar', 'aria-hidden': 'true' }, h('span', { class: 'ai-fill' })),
        );
        list.append(li);
      }
      setText(li.children[0] as HTMLElement, r.name);
      setText(li.children[1] as HTMLElement, r.stage);
      ((li.children[2] as HTMLElement).firstElementChild as HTMLElement).style.transform = `scaleX(${r.p})`;
    }
    for (const [k, li] of existing) if (!keep.has(k)) li.remove();
  }

  // ------------------------------------------------------------ summary
  function summaryView(cancelled: boolean): PhaseView {
    const st = ctrl.stats();
    const downloads = ctrl.adapter?.writesInPlace === false;
    const another = h('button', { type: 'button', class: 'btn' }, 'Convert another folder');
    another.addEventListener('click', () => deps.chooseFolder());
    const again = h('button', { type: 'button', class: 'btn' }, 'Check folder again');
    again.addEventListener('click', () => deps.checkAgain());
    const remaining = ctrl.items.filter((i) => i.status === 'queued').length;
    const cont = h('button', { type: 'button', class: 'btn btn-primary' }, `Continue (${fmt.count(remaining)} left)`);
    cont.addEventListener('click', () => deps.continueRun());
    const retry = h(
      'button',
      { type: 'button', class: 'btn btn-primary' },
      `Retry ${fmt.plural(st.failed, 'failed file')}`,
    );
    retry.addEventListener('click', () => ctrl.retryFailed());
    const buttons = [cont, again, another, retry];

    // Simple and Photographer: what was made, not how it compares to the
    // source (that mostly measures TIFF vs. JPEG; docs/ux.md).
    const brief = deps.level() !== 'expert';
    const took = st.elapsedMs ? fmt.duration(st.elapsedMs / 1000) : '';
    const headline = brief ? briefHeadline(st, cancelled, downloads) : [fullHeadline(st, cancelled, downloads)];
    const lines: HTMLElement[] = [];
    if (st.done && brief) {
      lines.push(
        h(
          'p',
          { class: 'sum-size' },
          h('span', { class: 'mono strong accent' }, fmt.bytes(st.outputBytesDone)),
          ' total · ',
          h('span', { class: 'mono strong' }, fmt.bytes(st.outputBytesDone / st.done)),
          downloads ? ' per JPEG' : ' per photo',
          took ? ` · ${took}.` : '.',
        ),
        h('p', null, 'Full resolution. Originals untouched.'),
      );
    } else if (st.done) {
      lines.push(
        h(
          'p',
          { class: 'sum-size' },
          h('span', { class: 'mono strong' }, fmt.bytes(st.inputBytesDone)),
          ' of source images became ',
          h('span', { class: 'mono strong accent' }, fmt.bytes(st.outputBytesDone)),
          ' of JPEGs ',
          h('span', { class: 'mono muted' }, `(${fmt.reduction(st.inputBytesDone, st.outputBytesDone)})`),
          '.',
        ),
      );
    }
    const extra: string[] = [];
    if (st.skipped) extra.push(`${fmt.plural(st.skipped, 'file')} skipped`);
    if (st.avgSsimulacra2 !== null) extra.push(`average SSIMULACRA2 ${fmt.fixed(st.avgSsimulacra2, 1)}`);
    if (st.avgPsnr !== null) extra.push(`PSNR ${fmt.fixed(st.avgPsnr, 1)} dB`);
    if (st.warnings) extra.push(`${fmt.plural(st.warnings, 'file')} with warnings`);
    if (extra.length) lines.push(h('p', { class: 'mono muted' }, extra.join(' · ')));
    if (cancelled) {
      lines.push(
        h(
          'p',
          null,
          remaining > 0
            ? `Unfinished conversions were discarded. Continue converts the remaining ${fmt.plural(remaining, 'file')} with the same settings and plan. Check folder again makes a new plan.`
            : 'Unfinished conversions were discarded.',
        ),
      );
    }
    if (downloads && st.done) {
      lines.push(
        h(
          'p',
          { class: 'small' },
          'Check your downloads: the browser may have asked before saving, blocked repeated downloads, or renamed files that already existed there.',
        ),
      );
    }
    if (ctrl.cleanupProblems.length) {
      lines.push(
        h(
          'div',
          { class: 'failed-box', role: 'note' },
          h('p', null, h('strong', null, 'Cleanup problems. '), 'Remove these files by hand:'),
          h('ul', { class: 'mono small' }, ...ctrl.cleanupProblems.map((c) => h('li', null, c))),
        ),
      );
    }
    const failedBox =
      st.failed > 0
        ? h(
            'div',
            { class: 'failed-box' },
            h(
              'p',
              null,
              h('strong', null, `${fmt.plural(st.failed, 'file')} failed. `),
              'Open a failed row below for the reason.',
            ),
            retry,
          )
        : null;
    const sizeNote =
      st.done && !brief
        ? h(
            'p',
            { class: 'muted small' },
            'File size savings depend on the original format, bit depth and compression. ',
            h('button', { type: 'button', class: 'linkbtn', onclick: () => openHelp('measure') }, 'Why?'),
          )
        : null;
    const verify =
      !cancelled && st.done
        ? h(
            'p',
            { class: 'small' },
            'Look through a few JPEGs at 100% before deleting anything. Keep your raw files and edits.',
          )
        : null;

    const diagnostics = h(
      'button',
      { type: 'button', class: 'linkbtn', 'aria-haspopup': 'dialog' },
      'Copy diagnostics…',
    );
    diagnostics.addEventListener('click', deps.showDiagnostics);
    const feedback = h(
      'p',
      { class: 'feedback-line small' },
      st.failed > 0 ? 'Something wrong? ' : 'How did it go? ',
      feedbackLink('Send feedback', deps.feedbackUrl),
      ' (a public GitHub issue; needs a GitHub account) · ',
      diagnostics,
    );
    // Only after a batch that wrote everything it planned: never on errors,
    // cleanup problems or a cancel.
    const success = !cancelled && st.done > 0 && st.failed === 0 && ctrl.cleanupProblems.length === 0;
    const el = h(
      'section',
      { class: `phase panel summary${cancelled ? ' is-cancelled' : ''}`, 'aria-labelledby': 'sum-h' },
      folderHead(
        cancelled ? 'Cancelled' : 'Done',
        h('div', { class: 'btn-row' }, cancelled && remaining > 0 ? cont : null, again, another),
      ),
      h('h1', { class: 'sum-title', id: 'sum-h' }, ...headline),
      ...lines,
      failedBox,
      verify,
      sizeNote,
      feedback,
      success && deps.desktopNote.show() ? desktopNote() : null,
    );
    return {
      el,
      update() {
        const starting = ctrl.phase === 'starting';
        for (const b of buttons) b.disabled = starting;
      },
    };
  }

  /**
   * The planned Mac app: a preview, not a product. Shown to Mac users under a
   * successful summary; "No thanks" or "Tell me more" ends it for good.
   */
  function desktopNote(): HTMLElement {
    const textId = nextId('desktop');
    const noThanks = h('button', { type: 'button', class: 'btn btn-quiet btn-small' }, 'No thanks');
    // Lightroom Classic wording only for its users (the planned export integration is Classic-only).
    const lightroom = deps.editor() === 'lightroomClassic';
    const more = siteLink('/desktop/', 'Tell me more →', { class: 'btn btn-small' });
    const el = h(
      'aside',
      { class: 'invite', 'aria-labelledby': textId },
      h(
        'p',
        null,
        h(
          'strong',
          { id: textId },
          lightroom ? 'Make this part of your Lightroom workflow.' : 'Make this part of your editor’s export.',
        ),
        lightroom
          ? ' We’re exploring PixelPareto for Mac, with native performance, direct export from Lightroom Classic and background processing.'
          : ' We’re exploring PixelPareto for Mac, with native performance, watched export folders and background processing.',
        ' Planned as a one-time purchase of $29; this browser app stays free.',
      ),
      h(
        'div',
        { class: 'btn-row' },
        // Shown only with a site (app.ts).
        more,
        noThanks,
      ),
    );
    // An answer either way: following "Tell me more" (also by middle click) or "No thanks".
    const answer = () => {
      deps.desktopNote.dismiss();
      // The note is gone: keep keyboard users at the summary's actions.
      const next = el.closest('.summary')?.querySelector<HTMLElement>('.folder-head button:not([disabled])');
      el.remove();
      (next ?? document.getElementById('main'))?.focus();
    };
    noThanks.addEventListener('click', answer);
    // After the browser has taken the click (a new tab), not before.
    more?.addEventListener('click', () => setTimeout(answer));
    more?.addEventListener('auxclick', (e) => {
      if (e.button === 1) setTimeout(answer);
    });
    return el;
  }

  function group(phase: Phase): { key: string; make: () => PhaseView } {
    switch (phase) {
      case 'empty':
        return { key: 'empty', make: () => dropView(false) };
      case 'scanning':
        // Re-planning an open folder (changed options) keeps the plan on screen.
        return current?.key === 'ready' && ctrl.summary
          ? { key: 'ready', make: planView }
          : { key: 'scanning', make: () => dropView(true) };
      case 'ready':
        return { key: 'ready', make: planView };
      case 'starting':
        // Keep whatever view started the run (plan, or summary for Continue/Retry).
        return current
          ? { key: current.key, make: () => (current as { view: PhaseView }).view }
          : { key: 'ready', make: planView };
      case 'running':
      case 'paused':
      case 'cancelling':
        return { key: 'progress', make: progressView };
      // How much the summary shows is part of the key: switching between
      // brief (Simple, Photographer) and Expert rebuilds it.
      case 'finished':
        return { key: `finished:${summaryKind()}`, make: () => summaryView(false) };
      case 'cancelled':
        return { key: `cancelled:${summaryKind()}`, make: () => summaryView(true) };
    }
  }

  const summaryKind = () => (deps.level() === 'expert' ? 'expert' : 'brief');

  let lastPhase: Phase | null = null;
  let lastSummary: unknown = null;
  let lastAdapter: unknown = null;
  function render(): void {
    const phase = ctrl.phase;
    const g = group(phase);
    // A scan can finish within one frame, so a new plan is told by its summary, not the phase.
    const newPlan = phase === 'ready' && ctrl.summary !== lastSummary;
    // A new plan (rescan) rebuilds the plan view; otherwise views persist within their group.
    if (!current || current.key !== g.key || newPlan) {
      // Re-planned in place (changed options in the sidebar): focus stays in
      // the sidebar. Safari leaves the body focused after such a click.
      const inPlace = current?.key === 'ready' && g.key === 'ready' && ctrl.adapter === lastAdapter;
      lastSummary = ctrl.summary;
      lastAdapter = ctrl.adapter;
      const view = g.make();
      const hadFocus =
        slot.contains(document.activeElement) ||
        (!inPlace && (document.activeElement === document.body || document.activeElement?.id === 'main'));
      replace(slot, view.el);
      current = { key: g.key, view };
      // A summary rebuilt for a level switch keeps the focus where it is.
      const levelOnly = phase === lastPhase && (phase === 'finished' || phase === 'cancelled');
      if (hadFocus && !levelOnly && g.key !== 'empty' && g.key !== 'scanning') {
        // Keep keyboard users oriented: focus the main action of the new view.
        (
          (view.el.querySelector('.btn-primary:not([disabled])') ??
            view.el.querySelector('button:not([disabled])')) as HTMLElement | null
        )?.focus();
      }
    }
    if (newPlan && ctrl.summary) {
      announce(`${fmt.plural(ctrl.summary.toConvert, 'image')} to convert.`);
    }
    if (phase !== lastPhase) {
      const st = ctrl.stats();
      if (phase === 'running' && lastPhase !== 'paused') announce('Conversion started.');
      if (phase === 'finished') announce(`Finished. ${st.done} converted, ${st.failed} failed, ${st.skipped} skipped.`);
      if (phase === 'cancelled') announce('Cancelled.');
      lastPhase = phase;
    }
    const st = ctrl.stats();
    if (st.failed > lastFailed) {
      const f = [...ctrl.items].reverse().find((i) => i.status === 'failed');
      if (f) alert.textContent = `Failed: ${f.input}. ${f.error?.message ?? ''}`;
    }
    lastFailed = st.failed;
    current?.view.update(st);
    setText(notice, ctrl.notice ?? '');
    notice.hidden = !ctrl.notice;
  }

  return { el, render, announce };
}
