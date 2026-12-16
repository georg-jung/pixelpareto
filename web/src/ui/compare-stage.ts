/**
 * The viewer of the comparison dialogs (Compare and Find your sweet spot):
 * a stage of stacked layers with synchronized pan and zoom (Fit, 100%,
 * 200%), drawn from worker renders. Each layer shows a downscaled overview
 * of the whole image plus, when zoomed in, a 1:1 crop of what is visible, so
 * memory depends on the screen, not on the image. Layers that are not on
 * screen are rendered too once the view is at rest, so flipping between
 * them has no gap.
 *
 * The owner decides what the layers show (`keyFor`: a key per content, null
 * while there is nothing to show), which are visible, and adds its own keys
 * and labels. Optionally, a split handle clips one layer to the right of it.
 */

import type { Outcome, Rendered } from '../worker/compare-client';
import type { RenderLayer, RenderRequest } from '../worker/protocol';
import {
  centered,
  clampView,
  contains,
  cropRect,
  cssScale,
  imageOrigin,
  overviewSize,
  pan,
  type Rect,
  type Size,
  stepZoom,
  type View,
  type Viewport,
  visibleRect,
  type Zoom,
  zoomLabel,
  zoomTo,
} from './compare-geometry';
import { h, nextId, segFace, setAttr, setText } from './dom';

const DETAIL_DELAY_MS = 60;

/** A segmented radio group (the toolbars' View, Zoom and Show controls). */
export function radioGroup<T extends string | number>(
  legend: string,
  options: { value: T; label: string }[],
  get: () => T,
  set: (v: T) => void,
): { el: HTMLFieldSetElement; inputs: HTMLInputElement[]; sync(): void } {
  const name = nextId('cmp-rg');
  const inputs = options.map((o) => {
    const input = h('input', { type: 'radio', name, value: String(o.value), class: 'sr-only' });
    input.addEventListener('change', () => {
      if (input.checked) set(o.value);
    });
    return { o, input };
  });
  const el = h(
    'fieldset',
    { class: 'cmp-group' },
    h('legend', { class: 'cmp-legend' }, legend),
    h(
      'div',
      { class: 'seg', style: `--cols:${options.length}` },
      ...inputs.map(({ o, input }) => h('label', { class: 'seg-opt' }, input, segFace(o.label))),
    ),
  );
  return {
    el,
    inputs: inputs.map((i) => i.input),
    sync() {
      const v = get();
      for (const { o, input } of inputs) input.checked = o.value === v;
    },
  };
}

/** A photo of the open folder, for the comparison dialogs. */
export interface ComparePhoto {
  /** Shown in the photo list (path relative to the folder). */
  label: string;
  /** Reads the source file (never writes). */
  file(): Promise<File>;
}

export interface StageDeps<L extends RenderLayer> {
  /** The layers, bottom to top. */
  layers: readonly L[];
  label: string;
  /** Keyboard help under the stage. */
  hint: string;
  /** What a layer should show now; null when there is nothing to show yet. */
  keyFor(layer: L): string | null;
  /** The layers on screen. */
  visible(): readonly L[];
  /** Layers whose crops are also kept while hidden (the others give theirs back). */
  keepDetail: readonly L[];
  render(slot: string, request: RenderRequest): Promise<Outcome<Rendered>>;
  /** Amplification for the difference layer. */
  gain(): number;
  /** Keys on the stage besides zoom and pan; true when handled. */
  onKey?(e: KeyboardEvent): boolean;
  /** After every layout (labels, data attributes). */
  onLayout?(): void;
  /** A render failed for a reason other than being replaced. */
  onRenderFailed(r: { code: string; message: string }): void;
  /** A render was drawn. */
  onDrew?(): void;
  /** A split handle that clips `layer` to the right of it. */
  split?: { layer: L; active(): boolean; label: string; valueText(percent: number): string };
}

export interface Stage {
  el: HTMLElement;
  hint: HTMLElement;
  /** Polite announcements (zoom, view). */
  announce: HTMLElement;
  zoomGroup: HTMLFieldSetElement;
  /** Tags at the top left and right of the stage. */
  tagLeft: HTMLElement;
  tagRight: HTMLElement;
  /** Show progress over the stage (null: none). */
  setBusy(progress: number | null): void;
  /** The image size (null: no image; forgets everything drawn). The view is centred at Fit when it changes. */
  setImage(size: Size | null): void;
  /** Lay out, then request what the layers lack. */
  refresh(): void;
  /** Drop everything drawn (the next refresh renders again). */
  forgetAll(): void;
  /** Back to Fit, centred. */
  resetView(): void;
  destroy(): void;
}

interface LayerEl {
  el: HTMLElement;
  ov: HTMLCanvasElement;
  det: HTMLCanvasElement;
  /** What the canvases show ("" = nothing). */
  ovKey: string;
  detKey: string;
  detRect: Rect | null;
  /** What is being requested. */
  ovWant: string;
  detWant: { key: string; rect: Rect } | null;
}

function draw(canvas: HTMLCanvasElement, pixels: ArrayBuffer, w: number, h: number): void {
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), w, h), 0, 0);
}

function clearCanvas(c: HTMLCanvasElement): void {
  c.width = 0;
  c.height = 0;
}

export function createStage<L extends RenderLayer>(deps: StageDeps<L>): Stage {
  let img: Size | null = null;
  let view: View = { zoom: 'fit', cx: 0, cy: 0 };
  let vp: Viewport = { w: 1, h: 1, dpr: 1 };
  let split = 0.5;
  let detailTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const layers = new Map<L, LayerEl>();
  for (const layer of deps.layers) {
    const ov = h('canvas', { class: 'cmp-ov', 'aria-hidden': 'true' });
    const det = h('canvas', { class: 'cmp-det', 'aria-hidden': 'true' });
    layers.set(layer, {
      el: h('div', { class: 'cmp-layer', dataset: { layer } }, ov, det),
      ov,
      det,
      ovKey: '',
      detKey: '',
      detRect: null,
      ovWant: '',
      detWant: null,
    });
  }
  const layer = (l: L) => layers.get(l) as LayerEl;
  const hintId = nextId('cmp-hint');
  const splitHandle = deps.split
    ? h('div', {
        class: 'cmp-split',
        role: 'slider',
        tabindex: '0',
        'aria-label': deps.split.label,
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-orientation': 'horizontal',
      })
    : null;
  const tagLeft = h('span', { class: 'cmp-tag cmp-tag-left', 'aria-hidden': 'true' });
  const tagRight = h('span', { class: 'cmp-tag cmp-tag-right', 'aria-hidden': 'true' });
  const busy = h('div', { class: 'cmp-busy', 'aria-hidden': 'true' }, h('span', { class: 'cmp-busy-bar' }));
  const stage = h(
    'div',
    {
      class: 'cmp-stage',
      tabindex: '0',
      role: 'group',
      'aria-roledescription': 'image comparison',
      'aria-label': deps.label,
      'aria-describedby': hintId,
    },
    ...[...layers.values()].map((l) => l.el),
    splitHandle,
    tagLeft,
    tagRight,
    busy,
  );
  const hint = h('p', { class: 'cmp-hint', id: hintId }, deps.hint);
  const announce = h('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
  const zoomGroup = radioGroup<string>(
    'Zoom',
    (['fit', 1, 2] as Zoom[]).map((z) => ({ value: String(z), label: zoomLabel(z) })),
    () => String(view.zoom),
    (v) => setZoom(v === 'fit' ? 'fit' : (Number(v) as Zoom)),
  );

  function measure(): void {
    vp = { w: Math.max(1, stage.clientWidth), h: Math.max(1, stage.clientHeight), dpr: window.devicePixelRatio || 1 };
  }

  function place(c: HTMLCanvasElement, r: Rect, o: { x: number; y: number }, s: number): void {
    c.style.transform = `translate(${o.x + r.x * s}px, ${o.y + r.y * s}px)`;
    c.style.width = `${r.w * s}px`;
    c.style.height = `${r.h * s}px`;
  }

  /** Position everything for the current view (synchronous, cheap). */
  function layout(): void {
    // Created before the dialog mounts: measure at the first layout with a size.
    if (vp.w === 1 && vp.h === 1) measure();
    const shown = new Set(deps.visible());
    for (const [name, l] of layers) l.el.hidden = !shown.has(name);
    stage.dataset.zoom = String(view.zoom);
    if (deps.split && splitHandle) {
      const active = deps.split.active();
      splitHandle.hidden = !active;
      const x = Math.round(split * vp.w);
      layer(deps.split.layer).el.style.clipPath = active ? `inset(0 0 0 ${x}px)` : '';
      splitHandle.style.transform = `translateX(${x}px)`;
      const pct = Math.round(split * 100);
      setAttr(splitHandle, 'aria-valuenow', String(pct));
      setAttr(splitHandle, 'aria-valuetext', deps.split.valueText(pct));
    }
    deps.onLayout?.();
    if (!img) return;
    const s = cssScale(view.zoom, img, vp);
    const o = imageOrigin(view, img, vp);
    stage.classList.toggle('cmp-pannable', view.zoom !== 'fit' && (img.w * s > vp.w || img.h * s > vp.h));
    for (const [name, l] of layers) {
      place(l.ov, { x: 0, y: 0, w: img.w, h: img.h }, o, s);
      l.ov.hidden = l.ovKey === '';
      // A crop of an older content is never shown over a newer overview.
      const showDet = view.zoom !== 'fit' && l.detRect !== null && l.detKey !== '' && l.detKey === deps.keyFor(name);
      l.det.hidden = !showDet;
      if (showDet && l.detRect) place(l.det, l.detRect, o, s);
    }
  }

  async function requestOverview(name: L, key: string): Promise<void> {
    if (!img) return;
    const l = layer(name);
    const size = overviewSize(img, vp);
    const want = `${key}@${size.w}x${size.h}`;
    if (l.ovWant === want || l.ovKey === want) return;
    l.ovWant = want;
    const req: RenderRequest = {
      layer: name,
      x: 0,
      y: 0,
      w: img.w,
      h: img.h,
      outW: size.w,
      outH: size.h,
      gain: deps.gain(),
    };
    const r = await deps.render(`ov-${name}`, req);
    if (destroyed || l.ovWant !== want) return;
    l.ovWant = '';
    if (!r.ok) {
      if (!r.cancelled) deps.onRenderFailed(r);
      return;
    }
    if (deps.keyFor(name) !== key) {
      refresh();
      return;
    }
    draw(l.ov, r.value.pixels, r.value.width, r.value.height);
    deps.onDrew?.();
    l.ovKey = want;
    layout();
  }

  async function requestDetail(name: L, key: string): Promise<void> {
    if (!img || view.zoom === 'fit') return;
    const l = layer(name);
    const visible = visibleRect(view, img, vp);
    if (visible.w === 0 || visible.h === 0) return;
    if (l.detKey === key && l.detRect && contains(l.detRect, visible)) return;
    if (l.detWant && l.detWant.key === key && contains(l.detWant.rect, visible)) return;
    const rect = cropRect(view, img, vp);
    l.detWant = { key, rect };
    const req: RenderRequest = { layer: name, ...rect, outW: rect.w, outH: rect.h, gain: deps.gain() };
    const r = await deps.render(`det-${name}`, req);
    if (destroyed || l.detWant?.rect !== rect) return;
    l.detWant = null;
    if (!r.ok) {
      if (!r.cancelled) deps.onRenderFailed(r);
      return;
    }
    if (deps.keyFor(name) !== key) {
      refresh();
      return;
    }
    draw(l.det, r.value.pixels, r.value.width, r.value.height);
    l.det.dataset.rect = `${rect.x},${rect.y},${rect.w},${rect.h}`; // read by the e2e tests
    deps.onDrew?.();
    l.detKey = key;
    l.detRect = rect;
    layout();
  }

  /** Drop a layer's crop (and its overview) with any render still on its way. */
  function forget(l: LayerEl, overview: boolean): void {
    clearCanvas(l.det);
    l.detKey = '';
    l.detRect = null;
    l.detWant = null;
    if (!overview) return;
    clearCanvas(l.ov);
    l.ovKey = l.ovWant = '';
  }

  /**
   * Lay out, then request what the layers lack, most visible first: overviews
   * and crops of the visible layers, then (when the view is at rest) the
   * hidden overviews and the hidden crops of `keepDetail`, so switching
   * views is instant without delaying what is on screen.
   */
  let detailRound = 0;
  function refresh(): void {
    if (destroyed) return;
    layout();
    if (!img) return;
    const shown = deps.visible();
    // A hidden layer without kept detail gives back its crop, which only fits this view.
    for (const [name, l] of layers) {
      if (!shown.includes(name) && !deps.keepDetail.includes(name)) forget(l, false);
    }
    const round = ++detailRound; // outdates any earlier round still waiting
    const each = (list: readonly L[], request: (l: L, key: string) => Promise<void>) =>
      Promise.all(
        list.map((l) => {
          const key = deps.keyFor(l);
          return key === null ? undefined : request(l, key);
        }),
      );
    const hidden = () => {
      if (round !== detailRound || drag !== null || destroyed) return;
      for (const l of deps.layers.filter((x) => !shown.includes(x))) {
        const key = deps.keyFor(l);
        if (key !== null) void requestOverview(l, key);
      }
      if (view.zoom === 'fit') return;
      for (const l of deps.keepDetail.filter((x) => !shown.includes(x))) {
        const key = deps.keyFor(l);
        if (key !== null) void requestDetail(l, key);
      }
    };
    // An overview of an older key stays visible until the new one arrives.
    const overviews = each(shown, requestOverview);
    if (detailTimer !== null) clearTimeout(detailTimer);
    detailTimer = null;
    if (view.zoom === 'fit') {
      void overviews.then(hidden);
      return;
    }
    detailTimer = setTimeout(() => {
      detailTimer = null;
      if (round === detailRound) void each(shown, requestDetail).then(hidden);
    }, DETAIL_DELAY_MS);
  }

  // ------------------------------------------------------------ interaction
  function setZoom(z: Zoom, px?: number, py?: number): void {
    if (!img) return;
    view = zoomTo(view, z, img, vp, px, py);
    zoomGroup.sync();
    setText(announce, `Zoom ${zoomLabel(z)}`);
    refresh();
  }

  function panBy(dx: number, dy: number): void {
    if (!img) return;
    view = pan(view, img, vp, dx, dy);
    refresh();
  }

  let drag: { id: number; x: number; y: number; kind: 'pan' | 'split' } | null = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const kind = splitHandle && e.target === splitHandle ? 'split' : 'pan';
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, kind };
    stage.setPointerCapture(e.pointerId);
    if (kind === 'split') splitHandle?.focus();
    else stage.focus();
    e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    if (drag.kind === 'split') {
      const r = stage.getBoundingClientRect();
      split = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      layout();
    } else {
      panBy(e.clientX - drag.x, e.clientY - drag.y);
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
  });
  const endDrag = (e: PointerEvent) => {
    if (drag?.id !== e.pointerId) return;
    drag = null;
    refresh(); // the hidden crops, skipped while dragging
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('dblclick', (e) => {
    if (e.target === splitHandle) return;
    const r = stage.getBoundingClientRect();
    setZoom(view.zoom === 'fit' ? 1 : 'fit', e.clientX - r.left, e.clientY - r.top);
  });
  stage.addEventListener(
    'wheel',
    (e) => {
      if (view.zoom === 'fit') return;
      e.preventDefault();
      panBy(-e.deltaX, -e.deltaY);
    },
    { passive: false },
  );
  stage.addEventListener('keydown', (e) => {
    if (e.target === splitHandle || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = (e.shiftKey ? 0.5 : 0.1) * Math.min(vp.w, vp.h);
    const k = e.key.toLowerCase();
    if (e.key === 'ArrowLeft') panBy(step, 0);
    else if (e.key === 'ArrowRight') panBy(-step, 0);
    else if (e.key === 'ArrowUp') panBy(0, step);
    else if (e.key === 'ArrowDown') panBy(0, -step);
    else if (k === 'f' || k === '0') setZoom('fit');
    else if (k === '1') setZoom(1);
    else if (k === '2') setZoom(2);
    else if (k === '+' || k === '=') setZoom(stepZoom(view.zoom, 1));
    else if (k === '-') setZoom(stepZoom(view.zoom, -1));
    else if (!deps.onKey?.(e)) return;
    e.preventDefault();
  });
  splitHandle?.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') split = Math.max(0, split - step);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') split = Math.min(1, split + step);
    else if (e.key === 'Home') split = 0;
    else if (e.key === 'End') split = 1;
    else if (e.key === 'PageDown') split = Math.max(0, split - 0.1);
    else if (e.key === 'PageUp') split = Math.min(1, split + 0.1);
    else return;
    e.preventDefault();
    e.stopPropagation();
    layout();
  });

  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const ro =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          measure();
          if (img) view = clampView(view, img, vp);
          layout();
          if (resizeTimer !== null) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            resizeTimer = null;
            refresh();
          }, 150);
        })
      : null;
  ro?.observe(stage);

  const forgetAll = () => {
    for (const l of layers.values()) forget(l, true);
  };
  /** Fit, centred (without a photo: Fit, so the zoom radios say so). */
  const resetView = () => {
    view = img ? clampView(centered(img), img, vp) : { zoom: 'fit', cx: 0, cy: 0 };
    zoomGroup.sync();
  };

  // The owner lays out first (stage.refresh()): its hooks may use the returned stage.
  zoomGroup.sync();
  measure();

  return {
    el: stage,
    hint,
    announce,
    zoomGroup: zoomGroup.el,
    tagLeft,
    tagRight,
    setBusy(progress) {
      busy.hidden = progress === null;
      busy.style.setProperty('--p', String(progress ?? 0));
      stage.setAttribute('aria-busy', progress === null ? 'false' : 'true');
    },
    setImage(size) {
      if (size === null) {
        img = null;
        forgetAll();
        resetView();
        return;
      }
      if (img && img.w === size.w && img.h === size.h) return;
      img = { ...size };
      measure();
      resetView();
    },
    refresh,
    forgetAll,
    resetView,
    destroy() {
      destroyed = true;
      ro?.disconnect();
      if (detailTimer !== null) clearTimeout(detailTimer);
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      forgetAll();
    },
  };
}
