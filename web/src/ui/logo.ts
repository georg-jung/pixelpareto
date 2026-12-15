/**
 * The mark: a Pareto frontier as a rising staircase of four optimal points,
 * cyan on black. Same drawing as public/favicon.svg.
 */

import { s } from './dom';

export const FRONTIER_PATH = 'M7 25V16H12V11H19V8H26';
export const FRONTIER_POINTS: readonly [number, number][] = [
  [7, 25],
  [12, 16],
  [19, 11],
  [26, 8],
];

export function logoMark(size = 32): SVGSVGElement {
  const svg = s('svg', {
    viewBox: '0 0 32 32',
    width: size,
    height: size,
    class: 'logo-mark',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  svg.append(
    s('rect', { x: 1, y: 1, width: 30, height: 30, fill: '#0b0b0b', stroke: 'currentColor', 'stroke-width': 2 }),
    s('path', {
      d: FRONTIER_PATH,
      fill: 'none',
      stroke: 'var(--accent)',
      'stroke-width': 2,
      'stroke-linejoin': 'miter',
    }),
    ...FRONTIER_POINTS.map(([x, y]) =>
      s('rect', { x: x - 2.5, y: y - 2.5, width: 5, height: 5, fill: 'var(--accent)' }),
    ),
  );
  return svg;
}

/**
 * Decorative figure for the drop zone: file size vs. visual quality, with
 * the encoder settings on the frontier highlighted.
 */
export function frontierFigure(): SVGSVGElement {
  const svg = s('svg', { viewBox: '0 0 240 200', class: 'frontier-fig', 'aria-hidden': 'true', focusable: 'false' });
  const dominated: [number, number][] = [
    [70, 150],
    [92, 128],
    [118, 140],
    [140, 104],
    [160, 122],
    [182, 86],
    [200, 108],
    [120, 168],
    [176, 150],
    [214, 74],
  ];
  const front: [number, number][] = [
    [38, 160],
    [62, 112],
    [98, 74],
    [150, 50],
    [212, 38],
  ];
  let d = `M${front[0]?.[0]} ${front[0]?.[1]}`;
  for (let i = 1; i < front.length; i++) {
    const [x, y] = front[i] as [number, number];
    d += `V${y}H${x}`;
  }
  svg.append(
    s('path', { d: 'M20 10V180H232', fill: 'none', stroke: 'var(--line-2)', 'stroke-width': 2 }),
    s('path', { d, fill: 'none', stroke: 'var(--edge)', 'stroke-width': 2 }),
    ...dominated.map(([x, y]) =>
      s('rect', { x: x - 3, y: y - 3, width: 6, height: 6, fill: 'none', stroke: 'var(--faint)', 'stroke-width': 1.5 }),
    ),
    ...front.map(([x, y]) => s('rect', { x: x - 5, y: y - 5, width: 10, height: 10, fill: 'var(--accent)' })),
  );
  const label = (x: number, y: number, t: string, anchor: string, rotate?: boolean) => {
    const el = s('text', {
      x,
      y,
      'text-anchor': anchor,
      fill: 'var(--faint)',
      'font-size': 9,
      'font-family': 'var(--mono)',
      'letter-spacing': 1.5,
      ...(rotate ? { transform: `rotate(-90 ${x} ${y})` } : {}),
    });
    el.textContent = t;
    return el;
  };
  svg.append(label(232, 195, 'FILE SIZE', 'end'), label(12, 10, 'QUALITY', 'end', true));
  return svg;
}
