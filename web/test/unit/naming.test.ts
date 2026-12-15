import { describe, expect, it } from 'vitest';
import cases from '../../../testdata/naming-cases.json';
import {
  compareCodePoints,
  type ExistingPolicy,
  isInput,
  isPartial,
  key,
  type Planned,
  partialName,
  plan,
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
      expect(plan(c.files, c.policy)).toEqual(c.expected);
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
    expect(isPartial(partialName('x.jpg'))).toBe(true);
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
