/**
 * Geometry of the comparison view, free of DOM: zoom levels, panning, the
 * visible part of the image and the pixel regions to request from the
 * worker.
 *
 * Coordinates: image pixels (upright), CSS pixels of the viewport, and
 * device pixels (CSS × devicePixelRatio). 100% shows one image pixel per
 * device pixel, as photo editors do; 200% two.
 */

export type Zoom = 'fit' | 1 | 2;
export const ZOOMS: readonly Zoom[] = ['fit', 1, 2];

export interface Size {
  w: number;
  h: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Viewport {
  /** CSS pixels. */
  w: number;
  h: number;
  dpr: number;
}

export interface View {
  zoom: Zoom;
  /** Image point at the viewport centre. */
  cx: number;
  cy: number;
}

/** Longest side of the overview render, in device pixels (bounds its memory). */
export const MAX_OVERVIEW_SIDE = 2560;
/** Largest render the core accepts (`MAX_RENDER_PIXELS` in preview.rs). */
export const MAX_RENDER_PIXELS = 4096 * 4096;
/** Crops extend this fraction of the visible size beyond each edge, so small pans need no new crop. */
export const CROP_MARGIN = 0.25;

/** Device pixels per image pixel. */
export function deviceScale(zoom: Zoom, img: Size, vp: Viewport): number {
  if (zoom !== 'fit') return zoom;
  return Math.min((vp.w * vp.dpr) / img.w, (vp.h * vp.dpr) / img.h);
}

/** CSS pixels per image pixel. */
export function cssScale(zoom: Zoom, img: Size, vp: Viewport): number {
  return deviceScale(zoom, img, vp) / vp.dpr;
}

export function centered(img: Size, zoom: Zoom = 'fit'): View {
  return { zoom, cx: img.w / 2, cy: img.h / 2 };
}

/** Keep the image covering the viewport where it can, centred where it is smaller. */
export function clampView(v: View, img: Size, vp: Viewport): View {
  const s = cssScale(v.zoom, img, vp);
  const halfW = vp.w / 2 / s;
  const halfH = vp.h / 2 / s;
  const clamp = (c: number, half: number, size: number) =>
    half * 2 >= size ? size / 2 : Math.min(size - half, Math.max(half, c));
  return { zoom: v.zoom, cx: clamp(v.cx, halfW, img.w), cy: clamp(v.cy, halfH, img.h) };
}

/** Where the image's top-left corner sits in the viewport, in CSS pixels. */
export function imageOrigin(v: View, img: Size, vp: Viewport): { x: number; y: number } {
  const s = cssScale(v.zoom, img, vp);
  return { x: vp.w / 2 - v.cx * s, y: vp.h / 2 - v.cy * s };
}

/** Image point under a viewport point (CSS pixels). */
export function toImage(v: View, img: Size, vp: Viewport, px: number, py: number): { x: number; y: number } {
  const s = cssScale(v.zoom, img, vp);
  const o = imageOrigin(v, img, vp);
  return { x: (px - o.x) / s, y: (py - o.y) / s };
}

/** Pan by a viewport distance in CSS pixels (content follows the pointer). */
export function pan(v: View, img: Size, vp: Viewport, dx: number, dy: number): View {
  const s = cssScale(v.zoom, img, vp);
  return clampView({ zoom: v.zoom, cx: v.cx - dx / s, cy: v.cy - dy / s }, img, vp);
}

/** Change zoom keeping the image point under (px, py) in place (default: the centre). */
export function zoomTo(v: View, zoom: Zoom, img: Size, vp: Viewport, px = vp.w / 2, py = vp.h / 2): View {
  if (zoom === 'fit') return clampView(centered(img, 'fit'), img, vp);
  const p = toImage(v, img, vp, px, py);
  const s = cssScale(zoom, img, vp);
  return clampView({ zoom, cx: p.x - (px - vp.w / 2) / s, cy: p.y - (py - vp.h / 2) / s }, img, vp);
}

/** The next zoom level in or out. */
export function stepZoom(z: Zoom, dir: 1 | -1): Zoom {
  const i = ZOOMS.indexOf(z) + dir;
  return ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i))] as Zoom;
}

/** The image pixels visible in the viewport (integer, clamped; may be empty only for empty viewports). */
export function visibleRect(v: View, img: Size, vp: Viewport): Rect {
  const a = toImage(v, img, vp, 0, 0);
  const b = toImage(v, img, vp, vp.w, vp.h);
  const x0 = Math.max(0, Math.floor(a.x));
  const y0 = Math.max(0, Math.floor(a.y));
  const x1 = Math.min(img.w, Math.ceil(b.x));
  const y1 = Math.min(img.h, Math.ceil(b.y));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/** The region to render 1:1 for a zoomed view: the visible part plus a margin. */
export function cropRect(v: View, img: Size, vp: Viewport, margin = CROP_MARGIN): Rect {
  const r = visibleRect(v, img, vp);
  if (r.w * r.h > MAX_RENDER_PIXELS) {
    // Very large screens: the centre of the visible area, within the limit.
    const f = Math.sqrt(MAX_RENDER_PIXELS / (r.w * r.h));
    const w = Math.floor(r.w * f);
    const h = Math.floor(r.h * f);
    return { x: r.x + Math.floor((r.w - w) / 2), y: r.y + Math.floor((r.h - h) / 2), w, h };
  }
  const mx = Math.ceil(r.w * margin);
  const my = Math.ceil(r.h * margin);
  const x0 = Math.max(0, r.x - mx);
  const y0 = Math.max(0, r.y - my);
  const x1 = Math.min(img.w, r.x + r.w + mx);
  const y1 = Math.min(img.h, r.y + r.h + my);
  const crop = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  // Too large with the margin (checked on the final, rounded size): no margin.
  return crop.w * crop.h > MAX_RENDER_PIXELS ? r : crop;
}

export function contains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  );
}

/**
 * Pixel size of the whole-image overview: the fit size in device pixels,
 * never larger than the image or MAX_OVERVIEW_SIDE.
 */
export function overviewSize(img: Size, vp: Viewport): Size {
  const s = Math.min(deviceScale('fit', img, vp), 1, MAX_OVERVIEW_SIDE / Math.max(img.w, img.h));
  return { w: Math.max(1, Math.round(img.w * s)), h: Math.max(1, Math.round(img.h * s)) };
}

/** The zoom label shown to the user. */
export function zoomLabel(z: Zoom): string {
  return z === 'fit' ? 'Fit' : `${z * 100}%`;
}
