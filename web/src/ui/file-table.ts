/**
 * Dense, windowed file table: only the visible rows exist in the DOM, so a
 * folder with thousands of TIFFs stays fast. One row at a time can be
 * expanded to show the per-file report.
 */

import type { BatchController, BatchItem, ItemStatus } from '../batch/controller';
import { itemProgress, reportWarnings } from '../batch/controller';
import { STAGE_LABELS, STAGES } from '../worker/protocol';
import { h, replace, setAttr, setText } from './dom';
import * as fmt from './format';

const ROW_H = 40;
const OVERSCAN = 8;

type Filter = 'all' | 'active' | 'failed' | 'done' | 'skipped';

const STATUS_LABEL: Record<ItemStatus, string> = {
  queued: 'Queued',
  reading: 'Reading',
  converting: 'Converting',
  writing: 'Writing',
  done: 'Done',
  skipped: 'Skipped',
  failed: 'Failed',
};

interface RowEl {
  root: HTMLElement;
  toggle: HTMLButtonElement;
  srStatus: HTMLElement;
  status: HTMLElement;
  bar: HTMLElement;
  name: HTMLElement;
  out: HTMLElement;
  inSize: HTMLElement;
  outSize: HTMLElement;
  saved: HTMLElement;
  ssim: HTMLElement;
  psnr: HTMLElement;
  time: HTMLElement;
  warn: HTMLElement;
  key: string;
}

function displayPath(i: BatchItem, name: string): string {
  return i.dir.length ? `${i.dir.join('/')}/${name}` : name;
}

function statusText(i: BatchItem): string {
  if (i.status === 'converting' && i.stage >= 0) {
    const stage = STAGES[i.stage];
    return stage ? STAGE_LABELS[stage] : 'Converting';
  }
  return STATUS_LABEL[i.status];
}

function warningCount(i: BatchItem): number {
  return reportWarnings(i.report).length;
}

export interface FileTable {
  el: HTMLElement;
  /** Re-render if anything changed; cheap to call every frame. */
  render(force?: boolean): void;
}

export function fileTable(ctrl: BatchController): FileTable {
  let filter: Filter = 'all';
  let expanded: number | null = null;
  let detailHeight = 0;
  let lastVersion = -1;
  let filtered: BatchItem[] = [];
  let measured = false;
  const rows = new Map<number, RowEl>();

  const filterBtns = new Map<Filter, HTMLButtonElement>();
  const filterLabels: [Filter, string][] = [
    ['all', 'All'],
    ['active', 'In progress'],
    ['done', 'Converted'],
    ['skipped', 'Skipped'],
    ['failed', 'Failed'],
  ];
  const filters = h(
    'div',
    { class: 'filters', role: 'toolbar', 'aria-label': 'Show files' },
    ...filterLabels.map(([f, label]) => {
      const b = h(
        'button',
        { type: 'button', class: 'chip', 'aria-pressed': f === filter ? 'true' : 'false' },
        h('span', null, label),
        h('span', { class: 'chip-n mono' }),
      );
      b.addEventListener('click', () => {
        filter = f;
        viewport.scrollTop = 0;
        render(true);
      });
      filterBtns.set(f, b);
      return b;
    }),
  );

  const head = h(
    'div',
    { class: 'tr th', role: 'row' },
    h('span', { class: 'td c-status', role: 'columnheader' }, 'Status'),
    h('span', { class: 'td c-name', role: 'columnheader' }, 'File'),
    h('span', { class: 'td c-num c-in', role: 'columnheader' }, 'TIFF'),
    h('span', { class: 'td c-num c-out', role: 'columnheader' }, 'JPEG'),
    h('span', { class: 'td c-num c-saved', role: 'columnheader', title: 'JPEG size compared to the TIFF' }, 'Change'),
    h('span', { class: 'td c-num c-metric', role: 'columnheader', title: 'SSIMULACRA2 (higher is better)' }, 'SSIMU2'),
    h('span', { class: 'td c-num c-metric', role: 'columnheader', title: 'PSNR in dB' }, 'PSNR'),
    h('span', { class: 'td c-num c-time', role: 'columnheader' }, 'Time'),
    h('span', { class: 'td c-warn', role: 'columnheader' }, h('span', { class: 'sr-only' }, 'Warnings')),
  );
  const spacer = h('div', { class: 'tspacer', 'aria-hidden': 'true' });
  const detailCell = h('div', { role: 'cell', 'aria-colspan': '9', class: 'tdetail-cell' });
  const detail = h('div', { class: 'tdetail', role: 'row', hidden: true }, detailCell);
  const empty = h('p', { class: 'tempty', hidden: true }, 'No files in this view.');
  const viewport = h('div', { class: 'tviewport', role: 'rowgroup', tabindex: '-1' }, spacer, detail);
  const table = h(
    'div',
    { class: 'table', role: 'table', 'aria-label': 'Files' },
    h('div', { role: 'rowgroup' }, head),
    viewport,
  );
  const el = h('section', { class: 'files', 'aria-label': 'Files' }, filters, table, empty);

  viewport.addEventListener('scroll', () => render(true), { passive: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => render(true)).observe(viewport);

  function matches(i: BatchItem): boolean {
    switch (filter) {
      case 'all':
        return true;
      case 'active':
        return i.status === 'reading' || i.status === 'converting' || i.status === 'writing' || i.status === 'queued';
      case 'done':
        return i.status === 'done';
      case 'skipped':
        return i.status === 'skipped';
      case 'failed':
        return i.status === 'failed';
    }
  }

  function makeRow(): RowEl {
    const toggle = h('button', { type: 'button', class: 'rowbtn', 'aria-expanded': 'false' });
    const name = h('span');
    const srStatus = h('span', { class: 'sr-only' });
    const out = h('span', { class: 'fout mono' });
    toggle.append(h('span', { class: 'fname mono' }, name, srStatus), out);
    const status = h('span', { class: 'st mono' });
    const bar = h('span', { class: 'st-bar', 'aria-hidden': 'true' });
    const cell = (cls: string) => h('span', { class: `td ${cls}`, role: 'cell' });
    const inSize = cell('c-num c-in mono');
    const outSize = cell('c-num c-out mono');
    const saved = cell('c-num c-saved mono');
    const ssim = cell('c-num c-metric mono');
    const psnr = cell('c-num c-metric mono');
    const time = cell('c-num c-time mono');
    const warn = cell('c-warn');
    const root = h(
      'div',
      { class: 'tr', role: 'row' },
      h('span', { class: 'td c-status', role: 'cell' }, status, bar),
      h('span', { class: 'td c-name', role: 'cell' }, toggle),
      inSize,
      outSize,
      saved,
      ssim,
      psnr,
      time,
      warn,
    );
    const r: RowEl = {
      root,
      toggle,
      srStatus,
      status,
      bar,
      name,
      out,
      inSize,
      outSize,
      saved,
      ssim,
      psnr,
      time,
      warn,
      key: '',
    };
    return r;
  }

  function updateRow(r: RowEl, i: BatchItem, index: number): void {
    const warnings = warningCount(i);
    const key = `${i.status}|${i.stage}|${i.fraction.toFixed(2)}|${i.outputBytes}|${expanded === i.id}|${warnings}|${index}`;
    if (r.key === key) return;
    r.key = key;
    r.root.dataset.status = i.status;
    setAttr(r.root, 'aria-rowindex', String(index + 2));
    setText(r.status, statusText(i));
    const busy = i.status === 'reading' || i.status === 'converting' || i.status === 'writing';
    r.bar.style.setProperty('--p', busy ? String(itemProgress(i)) : '0');
    setAttr(r.bar, 'hidden', !busy);
    setText(r.name, displayPath(i, i.input));
    setText(r.out, `→ ${i.output}`);
    setAttr(r.toggle, 'aria-expanded', expanded === i.id ? 'true' : 'false');
    setText(r.srStatus, `, ${STATUS_LABEL[i.status]}`);
    setText(r.inSize, i.inputBytes ? fmt.bytes(i.inputBytes) : '—');
    setText(r.outSize, i.status === 'done' ? fmt.bytes(i.outputBytes) : '');
    setText(r.saved, i.status === 'done' ? fmt.reduction(i.inputBytes, i.outputBytes) : '');
    const m = i.report?.metrics;
    setText(r.ssim, m ? fmt.fixed(m.ssimulacra2, 1) : '');
    setText(r.psnr, m ? (m.psnr === null ? '∞' : fmt.fixed(m.psnr, 1)) : '');
    setText(r.time, i.status === 'done' || i.status === 'failed' ? fmt.ms(i.finishedAt - i.startedAt) : '');
    replace(
      r.warn,
      warnings > 0
        ? h(
            'span',
            { class: 'warn-mark mono', title: `${warnings} warning${warnings === 1 ? '' : 's'}` },
            '!',
            h('span', { class: 'sr-only' }, `${warnings} warnings`),
          )
        : i.status === 'failed'
          ? h('span', { class: 'fail-mark mono', title: i.error?.code ?? 'failed' }, '×')
          : null,
    );
  }

  function renderDetail(i: BatchItem): void {
    const kv = (k: string, v: string | null | undefined) =>
      v ? h('div', { class: 'kv' }, h('dt', null, k), h('dd', { class: 'mono' }, v)) : null;
    const list = (k: string, v: string[] | undefined) => (v?.length ? kv(k, v.join(', ')) : null);
    const r = i.report;
    const blocks = [];
    if (i.status === 'failed' && i.error) {
      blocks.push(
        h(
          'div',
          { class: 'dblock dblock-error' },
          h('h4', { class: 'label' }, 'Failed'),
          h('p', null, i.error.message),
          h('p', { class: 'mono muted' }, `code: ${i.error.code}`),
        ),
      );
    }
    if (i.status === 'skipped') {
      blocks.push(
        h(
          'div',
          { class: 'dblock' },
          h('h4', { class: 'label' }, 'Skipped'),
          h('p', null, `${i.skipReason ?? 'Skipped'}: ${i.output}`),
        ),
      );
    }
    if (r) {
      blocks.push(
        h(
          'div',
          { class: 'dblock' },
          h('h4', { class: 'label' }, 'Source'),
          h(
            'dl',
            null,
            kv(
              'Format',
              `${r.input.format}, ${r.input.compression}, ${r.input.bitsPerSample}-bit ${r.input.colorModel}`,
            ),
            kv('Pixels', `${r.input.width} × ${r.input.height} (${fmt.megapixels(r.input.width, r.input.height)})`),
            r.input.orientation !== 1 ? kv('Orientation', `EXIF ${r.input.orientation}, applied to pixels`) : null,
            r.input.alphaFlattened ? kv('Alpha', 'flattened onto white') : null,
            kv('Color', r.color.source),
          ),
        ),
        h(
          'div',
          { class: 'dblock' },
          h('h4', { class: 'label' }, 'JPEG'),
          h(
            'dl',
            null,
            kv('File', i.output),
            kv('Size', `${fmt.bytes(i.outputBytes)} (${fmt.reduction(i.inputBytes, i.outputBytes)} vs. TIFF)`),
            kv(
              'Encoder',
              `Q${r.output.encode.quality} · ${r.output.encode.chroma ? `${r.output.encode.chroma[0]}:${r.output.encode.chroma[1]}:${r.output.encode.chroma[2]}` : 'gray'} · ${r.output.encode.progressive} · ${r.output.encode.effort}${r.output.encode.adaptiveQuantization ? '' : ' · no AQ'}`,
            ),
            kv('Color', r.color.output + (r.color.convertedToSrgb ? ' (converted)' : '')),
            kv('Profile', r.color.embeddedProfile ?? 'none embedded'),
            r.metrics
              ? kv(
                  'Measured',
                  `SSIMULACRA2 ${fmt.fixed(r.metrics.ssimulacra2, 2)} · PSNR ${r.metrics.psnr === null ? '∞' : `${fmt.fixed(r.metrics.psnr, 2)} dB`}`,
                )
              : null,
          ),
        ),
        r.target
          ? h(
              'div',
              { class: 'dblock' },
              h('h4', { class: 'label' }, 'Target search'),
              h(
                'dl',
                null,
                kv('Target', `SSIMULACRA2 ${r.target.target}`),
                kv('Result', r.target.reached ? 'reached' : 'not reached'),
                kv('Quality', `Q${fmt.fixed(r.target.chosenQuality, 1)} chosen`),
                kv(
                  'Tried',
                  r.target.attempts
                    .map((a) => `Q${fmt.fixed(a.quality, 1)} → ${fmt.fixed(a.ssimulacra2, 1)} / ${fmt.bytes(a.bytes)}`)
                    .join('; '),
                ),
              ),
            )
          : null,
        h(
          'div',
          { class: 'dblock' },
          h('h4', { class: 'label' }, 'Metadata'),
          h(
            'dl',
            null,
            kv('Captured', r.metadata.captureTime),
            kv('Camera', r.metadata.camera),
            kv('Lens', r.metadata.lens),
            list('Written', r.metadata.written) ?? kv('Written', 'nothing'),
            list('Removed', r.metadata.removed),
            r.metadata.sourceHadLocation ? kv('Location', r.metadata.locationWritten ? 'kept' : 'removed') : null,
          ),
        ),
        h(
          'div',
          { class: 'dblock' },
          h('h4', { class: 'label' }, 'Timings'),
          h(
            'dl',
            null,
            ...(['decode', 'color', 'encode', 'metadata', 'measure'] as const)
              .filter((k) => r.timingsMs[k] > 0.5)
              .map((k) => kv(k[0]?.toUpperCase() + k.slice(1), fmt.ms(r.timingsMs[k]))),
            kv('Total', fmt.ms(i.finishedAt - i.startedAt)),
          ),
        ),
      );
      if (r.warnings.length) {
        blocks.push(
          h(
            'div',
            { class: 'dblock dblock-warn' },
            h('h4', { class: 'label' }, 'Warnings'),
            h('ul', null, ...r.warnings.map((w) => h('li', null, w))),
          ),
        );
      }
    }
    if (!r && i.status !== 'failed' && i.status !== 'skipped') {
      blocks.push(h('div', { class: 'dblock' }, h('p', { class: 'muted' }, `Will be written as ${i.output}.`)));
    }
    replace(detailCell, h('div', { class: 'dgrid' }, ...blocks));
    setAttr(detailCell, 'aria-label', `Details for ${displayPath(i, i.input)}`);
  }

  function render(force = false): void {
    const versionChanged = ctrl.version !== lastVersion;
    if (!force && !versionChanged) return;
    if (versionChanged) {
      lastVersion = ctrl.version;
      const counts: Record<Filter, number> = { all: 0, active: 0, done: 0, skipped: 0, failed: 0 };
      filtered = [];
      measured = false;
      for (const i of ctrl.items) {
        counts.all += 1;
        if (i.status === 'done') counts.done += 1;
        else if (i.status === 'skipped') counts.skipped += 1;
        else if (i.status === 'failed') counts.failed += 1;
        else counts.active += 1;
        if (i.report?.metrics) measured = true;
        if (matches(i)) filtered.push(i);
      }
      for (const [f, b] of filterBtns) {
        setText(b.querySelector('.chip-n') as HTMLElement, fmt.count(counts[f]));
        setAttr(b, 'hidden', f !== 'all' && f !== filter && counts[f] === 0);
      }
    } else {
      filtered = ctrl.items.filter(matches);
    }
    for (const [f, b] of filterBtns) setAttr(b, 'aria-pressed', f === filter ? 'true' : 'false');
    el.classList.toggle('has-metrics', measured);
    setAttr(empty, 'hidden', filtered.length > 0);

    const expIndex = expanded === null ? -1 : filtered.findIndex((i) => i.id === expanded);
    if (expIndex < 0 && expanded !== null) {
      expanded = null;
    }
    const extra = expIndex >= 0 ? detailHeight : 0;
    setAttr(table, 'aria-rowcount', String(filtered.length + 1 + (expIndex >= 0 ? 1 : 0)));
    spacer.style.height = `${filtered.length * ROW_H + extra}px`;
    const maxVisibleHeight = Math.min(filtered.length * ROW_H + extra, Math.max(320, window.innerHeight * 0.7));
    viewport.style.height = `${Math.max(ROW_H * Math.min(filtered.length, 3), maxVisibleHeight)}px`;

    const top = viewport.scrollTop;
    const height = viewport.clientHeight || 600;
    const yOf = (idx: number) => idx * ROW_H + (expIndex >= 0 && idx > expIndex ? detailHeight : 0);
    // Find first visible row (accounting for the detail block).
    let first = Math.floor(top / ROW_H);
    if (expIndex >= 0 && first > expIndex) first = Math.max(expIndex, Math.floor((top - detailHeight) / ROW_H));
    first = Math.max(0, first - OVERSCAN);
    let last = first;
    while (last < filtered.length && yOf(last) < top + height + OVERSCAN * ROW_H) last += 1;

    const keep = new Set<number>();
    for (let idx = first; idx < last; idx++) {
      const item = filtered[idx];
      if (!item) continue;
      keep.add(item.id);
      let r = rows.get(item.id);
      if (!r) {
        r = makeRow();
        const id = item.id;
        r.toggle.addEventListener('click', () => {
          expanded = expanded === id ? null : id;
          render(true);
        });
        rows.set(item.id, r);
        viewport.append(r.root);
      }
      r.root.style.transform = `translateY(${yOf(idx)}px)`;
      updateRow(r, item, idx + (expIndex >= 0 && idx > expIndex ? 1 : 0));
    }
    for (const [id, r] of rows) {
      if (!keep.has(id)) {
        // Keep a focused row alive so keyboard focus is not lost while scrolling.
        if (r.root.contains(document.activeElement)) continue;
        r.root.remove();
        rows.delete(id);
      }
    }

    if (expIndex >= 0) {
      const item = filtered[expIndex] as BatchItem;
      const dkey = `${item.id}|${item.status}|${item.outputBytes}`;
      if (detail.dataset.key !== dkey) {
        detail.dataset.key = dkey;
        renderDetail(item);
      }
      detail.hidden = false;
      detail.style.transform = `translateY(${(expIndex + 1) * ROW_H}px)`;
      setAttr(detail, 'aria-rowindex', String(expIndex + 3));
      const hgt = detail.offsetHeight;
      if (hgt !== detailHeight) {
        detailHeight = hgt;
        requestAnimationFrame(() => render(true));
      }
    } else {
      detail.hidden = true;
      detail.dataset.key = '';
      detailHeight = 0;
    }
  }

  return { el, render };
}
