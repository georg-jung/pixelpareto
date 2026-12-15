import { describe, expect, it } from 'vitest';
import cases from '../../../testdata/naming-cases.json';
import partialCases from '../../../testdata/partial-cases.json';
import {
  compareCodePoints,
  type ExistingPolicy,
  isInput,
  isPartial,
  key,
  type Planned,
  partialName,
  plan,
  writerPartialName,
} from '../../src/batch/naming';

interface Case {
  name: string;
  files: string[];
  policy: ExistingPolicy;
  expected: Planned[];
}

describe('naming: shared vectors with naming.rs', () => {
  const all = cases as Case[];
  it('has the shared vectors', () => {
    expect(all.length).toBeGreaterThanOrEqual(10);
  });
  for (const c of all) {
    it(c.name, () => {
      expect(plan(c.files, c.policy, (c as { dirs?: string[] }).dirs ?? [])).toEqual(c.expected);
    });
  }
});

describe('naming: properties', () => {
  const names = ['a.tif', 'A.TIF', 'a.png', 'a.tiff', 'a.jpg', 'a (2).jpg', 'a.tif.jpg', 'b.tif'];
  for (const policy of ['skip', 'keepBoth', 'replace'] as const) {
    it(`outputs never collide (${policy})`, () => {
      const p = plan(names, policy);
      const writes = p.filter((x) => x.action !== 'skip').map((x) => x.output);
      expect(new Set(writes.map(key)).size).toBe(writes.length);
      for (const w of writes) {
        expect(w.endsWith('.jpg')).toBe(true);
        expect(names.some((n) => isInput(n) && key(n) === key(w))).toBe(false);
        if (policy === 'keepBoth') expect(names.some((n) => key(n) === key(w))).toBe(false);
      }
    });
  }

  it('folds case and normalization', () => {
    expect(key('Café.TIF')).toBe(key('Café.tif'));
    expect(key('STRASSE.tif')).toBe(key('strasse.tif'));
  });

  it('detects inputs and partials', () => {
    expect(isInput('x.tif') && isInput('x.TIFF') && isInput('x.png')).toBe(true);
    expect(isInput('.x.tif') || isInput('x.jpg') || isInput('tif') || isInput('.tif')).toBe(false);
    expect(isInput(partialName('x.jpg'))).toBe(false);
    expect(isPartial(partialName('x.jpg'))).toBe(false);
    expect(isPartial(partialName('x.jpg.tok-0'))).toBe(true);
    expect(partialName('x.jpg')).toBe('.x.jpg.pixelpareto-partial');
  });

  it('orders like Rust strings (code points, not UTF-16 units)', () => {
    // U+FF21 (fullwidth A) < U+1F4F7 (camera) by code point, but not by UTF-16 unit.
    const a = 'Ａ.tif';
    const b = '\u{1f4f7}.tif';
    expect(compareCodePoints(a, b)).toBeLessThan(0);
    expect(plan([b, a], 'skip').map((p) => p.input)).toEqual([a, b]);
  });

  it('is deterministic regardless of listing order', () => {
    const shuffled = [...names].reverse();
    expect(plan(shuffled, 'keepBoth')).toEqual(plan(names, 'keepBoth'));
  });
});

describe('naming: web extensions', () => {
  it('directories occupy output names but are never skipped or replaced', () => {
    const files = ['print.tif', 'print (2).jpg'];
    const dirs = ['print.jpg', 'PRINT (3).JPG'];
    // A numbered name that exists as a file behaves like any existing output
    // (an earlier run produced it), so re-runs resume.
    expect(plan(files, 'skip', dirs)).toEqual([{ action: 'skip', input: 'print.tif', output: 'print (2).jpg' }]);
    expect(plan(files, 'replace', dirs)).toEqual([{ action: 'replace', input: 'print.tif', output: 'print (2).jpg' }]);
    expect(plan(files, 'keepBoth', dirs)).toEqual([{ action: 'write', input: 'print.tif', output: 'print (4).jpg' }]);
    expect(plan(['x.tif'], 'replace', ['x.jpg'])).toEqual([{ action: 'write', input: 'x.tif', output: 'x (2).jpg' }]);
    // Without directories the result equals naming.rs.
    expect(plan(['a.tif'], 'skip', [])).toEqual(plan(['a.tif'], 'skip'));
  });

  it('shared partial-name vectors', () => {
    expect(partialCases.length).toBeGreaterThanOrEqual(10);
    for (const c of partialCases) expect(isPartial(c.name), `${c.name}: ${c.why}`).toBe(c.partial);
  });

  it('per-writer partial names are recognized as partials and stay short', () => {
    const p = writerPartialName('a.jpg', 'ab12', 3);
    expect(p).toBe('.a.jpg.ab12-3.pixelpareto-partial');
    expect(isPartial(p) && !isInput(p)).toBe(true);
    const long = writerPartialName(`${'é'.repeat(120)}.jpg`, 'ab12', 1);
    expect(isPartial(long)).toBe(true);
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(240);
    expect(writerPartialName(`${'é'.repeat(120)}.jpg`, 'ab12', 1)).toBe(long);
  });
});
