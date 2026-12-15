import { describe, expect, it } from 'vitest';
import {
  CROP_MARGIN,
  centered,
  clampView,
  contains,
  cropRect,
  cssScale,
  deviceScale,
  imageOrigin,
  MAX_OVERVIEW_SIDE,
  MAX_RENDER_PIXELS,
  overviewSize,
  pan,
  stepZoom,
  toImage,
  visibleRect,
  zoomLabel,
  zoomTo,
} from '../../src/ui/compare-geometry';

const img = { w: 6000, h: 4000 };
const vp = { w: 1000, h: 600, dpr: 2 };

describe('comparison geometry', () => {
  it('fits the whole image and maps 100% to one image pixel per device pixel', () => {
    expect(deviceScale('fit', img, vp)).toBeCloseTo(0.3); // min(2000/6000, 1200/4000)
    expect(deviceScale(1, img, vp)).toBe(1);
    expect(cssScale(1, img, vp)).toBe(0.5);
    expect(cssScale(2, img, vp)).toBe(1);
    const v = clampView(centered(img), img, vp);
    const r = visibleRect(v, img, vp);
    expect(r).toEqual({ x: 0, y: 0, w: 6000, h: 4000 });
  });

  it('keeps a zoomed image covering the viewport and centres what is smaller', () => {
    const v = clampView({ zoom: 1, cx: -500, cy: 99999 }, img, vp);
    // Visible at 100%: 2000 × 1200 image pixels.
    expect(v.cx).toBe(1000);
    expect(v.cy).toBe(3400);
    const small = { w: 300, h: 200 };
    const s = clampView({ zoom: 2, cx: 0, cy: 0 }, small, vp);
    expect(s).toEqual({ zoom: 2, cx: 150, cy: 100 });
  });

  it('pans with the pointer and stops at the edges', () => {
    const v = clampView({ zoom: 1, cx: 3000, cy: 2000 }, img, vp);
    // Dragging right by 100 CSS px moves the view 200 image px left (dpr 2).
    expect(pan(v, img, vp, 100, 0).cx).toBe(2800);
    expect(pan(v, img, vp, -100, -50).cy).toBe(2100);
    expect(pan(v, img, vp, 1e6, 0).cx).toBe(1000);
  });

  it('zooms around the point under the pointer', () => {
    const fit = clampView(centered(img), img, vp);
    const at = { x: 250, y: 150 };
    const before = toImage(fit, img, vp, at.x, at.y);
    const z = zoomTo(fit, 1, img, vp, at.x, at.y);
    const after = toImage(z, img, vp, at.x, at.y);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    expect(zoomTo(z, 'fit', img, vp)).toEqual(clampView(centered(img), img, vp));
  });

  it('places the image origin consistently with toImage', () => {
    const v = { zoom: 2 as const, cx: 1234, cy: 987 };
    const o = imageOrigin(v, img, vp);
    expect(toImage(v, img, vp, o.x, o.y)).toEqual({ x: 0, y: 0 });
  });

  it('requests a crop of the visible part plus a margin, clamped to the image', () => {
    const v = clampView({ zoom: 1, cx: 3000, cy: 2000 }, img, vp);
    const vis = visibleRect(v, img, vp);
    expect(vis).toEqual({ x: 2000, y: 1400, w: 2000, h: 1200 });
    const crop = cropRect(v, img, vp);
    expect(crop).toEqual({
      x: 2000 - 2000 * CROP_MARGIN,
      y: 1400 - 1200 * CROP_MARGIN,
      w: 2000 * (1 + 2 * CROP_MARGIN),
      h: 1200 * (1 + 2 * CROP_MARGIN),
    });
    expect(contains(crop, vis)).toBe(true);
    const corner = cropRect(clampView({ zoom: 1, cx: 0, cy: 0 }, img, vp), img, vp);
    expect(corner.x).toBe(0);
    expect(corner.y).toBe(0);
    expect(contains(crop, { x: 1000, y: 1400, w: 10, h: 10 })).toBe(false);
  });

  it('keeps crops within the render limit on very large screens', () => {
    const big = { w: 12000, h: 9000 };
    const portrait = { w: 1440, h: 2560, dpr: 2 }; // 2880 × 5120 device pixels at 100%
    const v = clampView({ zoom: 1, cx: 6000, cy: 4500 }, big, portrait);
    const crop = cropRect(v, big, portrait);
    expect(crop.w * crop.h).toBeLessThanOrEqual(MAX_RENDER_PIXELS);
    expect(contains(crop, visibleRect(v, big, portrait))).toBe(true);
    const huge = { w: 3000, h: 3000, dpr: 2 }; // 36 MP visible
    const c2 = cropRect(clampView({ zoom: 1, cx: 6000, cy: 4500 }, big, huge), big, huge);
    expect(c2.w * c2.h).toBeLessThanOrEqual(MAX_RENDER_PIXELS);
    expect(c2.w).toBeGreaterThan(3000);
    // Rounded margins must not push a crop over the limit (3600 × 2071 visible).
    const edge = { w: 1800, h: 1035.5, dpr: 2 };
    const c3 = cropRect(clampView({ zoom: 1, cx: 6000, cy: 4500 }, big, edge), big, edge);
    expect(c3.w * c3.h).toBeLessThanOrEqual(MAX_RENDER_PIXELS);
  });

  it('bounds the overview by the screen, the image and a fixed maximum', () => {
    expect(overviewSize(img, vp)).toEqual({ w: 1800, h: 1200 });
    expect(overviewSize({ w: 400, h: 300 }, vp)).toEqual({ w: 400, h: 300 });
    const huge = overviewSize({ w: 20000, h: 1000 }, { w: 4000, h: 4000, dpr: 2 });
    expect(Math.max(huge.w, huge.h)).toBeLessThanOrEqual(MAX_OVERVIEW_SIDE);
  });

  it('steps between the three zoom levels', () => {
    expect(stepZoom('fit', 1)).toBe(1);
    expect(stepZoom(1, 1)).toBe(2);
    expect(stepZoom(2, 1)).toBe(2);
    expect(stepZoom(1, -1)).toBe('fit');
    expect(stepZoom('fit', -1)).toBe('fit');
    expect([zoomLabel('fit'), zoomLabel(1), zoomLabel(2)]).toEqual(['Fit', '100%', '200%']);
  });
});
