import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../../src/settings/model';
import { applyStop, DETAIL_STOPS, detectStop, stopLabel } from '../../src/settings/presets';
import {
  type Answer,
  answer,
  bytesAt,
  coverageText,
  FIRST_PAIR,
  LOWER_PAIR,
  nextPhoto,
  type PhotoResult,
  preferred,
  recommend,
  resultText,
  roundText,
  savings,
  savingsText,
  sides,
  start,
  stopSettings,
  UPPER_PAIR,
} from '../../src/ui/sweet-spot';

const q = (i: number) => DETAIL_STOPS[i]?.quality;
/** Smaller stop shown as A (random() < 0.5) or as B. */
const smallerIsA = () => 0;
const smallerIsB = () => 0.99;

/** Answer both rounds, the answers given in terms of the stops (not the sides). */
function play(first: 'smaller' | 'larger' | 'same', second: 'smaller' | 'larger' | 'same', random = smallerIsA) {
  const side = (s: ReturnType<typeof start>, pick: typeof first): Answer => {
    const r = s.rounds[s.rounds.length - 1];
    if (!r || pick === 'same') return 'same';
    const want = pick === 'smaller' ? r.pair[0] : r.pair[1];
    return sides(r).a === want ? 'a' : 'b';
  };
  let s = start(random);
  s = answer(s, side(s, first), random);
  s = answer(s, side(s, second), random);
  return s;
}

describe('sweet spot staircase', () => {
  it('starts with Q82 against Balanced', () => {
    expect(FIRST_PAIR.map(q)).toEqual([82, 87]);
    expect(UPPER_PAIR.map(q)).toEqual([87, 95]);
    expect(LOWER_PAIR.map(q)).toEqual([78, 82]);
    const s = start(smallerIsA);
    expect(s.rounds).toHaveLength(1);
    expect(s.result).toBeNull();
  });

  it('assigns A and B with the injected randomness', () => {
    expect(sides(start(smallerIsA).rounds[0] as never)).toEqual({ a: FIRST_PAIR[0], b: FIRST_PAIR[1] });
    expect(sides(start(smallerIsB).rounds[0] as never)).toEqual({ a: FIRST_PAIR[1], b: FIRST_PAIR[0] });
    // Round 2 draws again.
    const draws = [0, 0.9];
    const s = answer(
      start(() => draws.shift() ?? 0),
      'same',
      () => draws.shift() ?? 0,
    );
    expect(s.rounds[1]?.a).toBe(1);
  });

  it('goes up only when Balanced is preferred in round 1', () => {
    for (const [first, pair] of [
      ['larger', UPPER_PAIR],
      ['same', LOWER_PAIR],
      ['smaller', LOWER_PAIR],
    ] as const) {
      for (const random of [smallerIsA, smallerIsB]) {
        const s = play(first, 'same', random);
        expect(s.rounds[1]?.pair, first).toEqual(pair);
      }
    }
  });

  it('round 2 keeps the larger stop only when it is preferred', () => {
    const cases = [
      ['larger', 'larger', 95],
      ['larger', 'same', 87],
      ['larger', 'smaller', 87],
      ['same', 'larger', 82],
      ['same', 'same', 78],
      ['same', 'smaller', 78],
      ['smaller', 'larger', 82],
      ['smaller', 'same', 78],
      ['smaller', 'smaller', 78],
    ] as const;
    for (const [first, second, result] of cases) {
      for (const random of [smallerIsA, smallerIsB]) {
        const s = play(first, second, random);
        expect(q(s.result as number), `${first}/${second}`).toBe(result);
        expect(s.rounds.map((r) => r.answer)).not.toContain(null);
      }
    }
  });

  it('ignores answers after the result', () => {
    const s = play('same', 'same');
    expect(answer(s, 'a', smallerIsA)).toBe(s);
  });

  it('maps answers to the stop shown on that side', () => {
    const r = { pair: FIRST_PAIR, a: 1 as const, answer: 'a' as Answer };
    expect(preferred(r)).toBe(FIRST_PAIR[1]);
    expect(preferred({ ...r, answer: 'b' })).toBe(FIRST_PAIR[0]);
    expect(preferred({ ...r, answer: 'same' })).toBeNull();
    expect(preferred({ ...r, answer: null })).toBeNull();
  });

  it('encodes each stop exactly as Use writes it: the stop on top of the panel settings', () => {
    const panel = {
      ...defaultSettings(),
      effort: 'fast' as const,
      progressive: 'search' as const,
      targetSsimulacra2: 80,
      color: 'convertToSrgb' as const,
      measure: 'full' as const,
    };
    for (const i of [...FIRST_PAIR, ...UPPER_PAIR, ...LOWER_PAIR]) {
      const s = stopSettings(panel, i);
      expect(detectStop(s)).toBe(i);
      // What "Use my sweet spot" writes (applyStop), measured or not.
      expect({ ...s, measure: panel.measure }).toEqual(applyStop(panel, i));
      expect(s).toMatchObject({
        chroma: 'auto',
        effort: 'fast',
        progressive: 'search',
        targetSsimulacra2: null,
        measure: 'off',
        color: 'convertToSrgb',
        metadata: panel.metadata,
      });
    }
  });
});

describe('sweet spot reveal', () => {
  const at = (quality: number) => DETAIL_STOPS.findIndex((d) => d.quality === quality);

  it('names preset stops by name and the others by quality', () => {
    expect(stopLabel(at(87))).toBe('Balanced');
    expect(stopLabel(at(78))).toBe('Smaller files');
    expect(stopLabel(at(95))).toBe('Extra detail');
    expect(stopLabel(at(82))).toBe('Q82');
  });

  it('says which side was which, with this photo’s sizes and the choice', () => {
    const r = { pair: FIRST_PAIR, a: 1 as const, answer: 'a' as Answer };
    expect(roundText(1, r, [300_000, 410_000])).toBe(
      'Round 1: A was Balanced (400 KB), B was Q82 (293 KB). You preferred A.',
    );
    expect(roundText(2, { pair: LOWER_PAIR, a: 0, answer: 'same' }, [2_000_000, 2_400_000])).toBe(
      'Round 2: A was Smaller files (1.9 MB), B was Q82 (2.3 MB). You saw no visible difference.',
    );
    expect(roundText(2, { pair: UPPER_PAIR, a: 0, answer: 'b' }, [1, 2])).toMatch(/You preferred B\.$/);
  });

  it('gives the result its typical size and the comparison with Balanced where it was measured', () => {
    const panel = defaultSettings();
    const result = (i: number) => resultText(i, stopSettings(panel, i));
    expect(result(at(87))).toEqual({
      name: 'Balanced',
      detail: 'Quality 87',
      size: '≈3.8 MB per 24 MP photo',
      vs: '',
      saved: 'Saved as “Your sweet spot”: Simple marks Balanced with it.',
    });
    expect(result(at(78))).toMatchObject({ name: 'Smaller files', size: '≈2.4 MB per 24 MP photo' });
    expect(result(at(78)).vs).toMatch(/^38\s%\ssmaller\sthan\sBalanced$/);
    expect(result(at(95)).vs).toMatch(/^78\s%\slarger\sthan\sBalanced$/);
    expect(result(at(82))).toMatchObject({ name: 'Q82', detail: 'Between Smaller files and Balanced' });
    // Fast speed: no typical size (measured at Optimized); the reveal shows only this photo's sizes.
    const fast = { ...panel, effort: 'fast' as const };
    expect(resultText(at(82), stopSettings(fast, at(82)))).toEqual({
      name: 'Q82',
      detail: 'Between Smaller files and Balanced',
      size: '',
      vs: '',
      saved: 'Saved as “Your sweet spot”: Simple offers it next to the presets.',
    });
  });
});

describe('calibration over several photos', () => {
  const at = (quality: number) => DETAIL_STOPS.findIndex((d) => d.quality === quality);
  /** Pick photos one after another, as "Next photo" does. */
  const picks = (count: number, used: number[] = []) => {
    const out = [...used];
    for (let p = nextPhoto(count, out); p !== null && out.length < 5; p = nextPhoto(count, out)) out.push(p);
    return out.slice(used.length);
  };

  it('picks a spread over the folder: the middles of five equal parts, farthest first', () => {
    expect(picks(152)).toEqual([15, 136, 76, 45, 106]);
    expect(picks(10)).toEqual([1, 9, 5, 3, 7]);
    // Up to five photos: each one, in order of distance.
    expect(picks(1)).toEqual([0]);
    expect(picks(2)).toEqual([0, 1]);
    expect(picks(3)).toEqual([0, 2, 1]);
    expect(picks(5)).toEqual([0, 4, 2, 1, 3]);
    expect(nextPhoto(0, [])).toBeNull();
    expect(nextPhoto(2, [0, 1])).toBeNull();
    // Deterministic.
    expect(picks(152)).toEqual(picks(152));
  });

  it('works around photos the user chose', () => {
    // Next to a slot: that slot counts as covered (45 is never picked).
    expect(picks(152, [46])).toEqual([136, 15, 76, 106]);
    // Every slot has a photo on it: the free photo farthest from them.
    expect(nextPhoto(5, [0, 1, 2, 3])).toBe(4);
    expect(nextPhoto(10, [1, 3, 5, 7, 9])).toBe(0);
    for (const used of [[0], [151], [15, 16, 17], [0, 1, 2, 3]]) {
      const p = nextPhoto(152, used);
      expect(used).not.toContain(p);
    }
  });

  it('recommends the largest result up to 3 photos, from 4 with one exception', () => {
    const r = (...q: number[]) => recommend(q.map(at));
    const of = (x: ReturnType<typeof recommend>) => ({ q: DETAIL_STOPS[x.stop]?.quality, short: x.short });
    expect(of(r(82))).toEqual({ q: 82, short: 0 });
    expect(of(r(78, 87))).toEqual({ q: 87, short: 0 });
    expect(of(r(78, 82, 95))).toEqual({ q: 95, short: 0 });
    expect(of(r(78, 82, 82, 95))).toEqual({ q: 82, short: 1 });
    expect(of(r(78, 78, 78, 78, 87))).toEqual({ q: 78, short: 1 });
    // Ties: two photos at the top are no exception.
    expect(of(r(78, 82, 95, 95))).toEqual({ q: 95, short: 0 });
    expect(of(r(82, 82, 82, 82, 82))).toEqual({ q: 82, short: 0 });
    expect(r(78, 82, 82, 95).above).toBe(at(95));
    expect(r(82, 82).above).toBeNull();
  });

  it('says on how many photos it is enough', () => {
    const t = (...q: number[]) => coverageText(recommend(q.map(at)), q.length);
    expect(t(82)).toBe('Enough on this photo.');
    expect(t(82, 78)).toBe('Enough on both photos.');
    expect(t(82, 78, 87)).toBe('Enough on all 3 photos.');
    expect(t(82, 82, 82, 87)).toBe('Enough on 3 of 4 photos; on one you preferred Balanced.');
    expect(t(82, 82, 82, 78, 95)).toBe('Enough on 4 of 5 photos; on one you preferred Extra detail.');
  });

  it('sizes at a stop: encoded if it was, else from the photo’s Balanced size by the typical ratio', () => {
    const p: PhotoResult = { result: at(82), bytes: { [at(82)]: 300, [at(87)]: 400, [at(78)]: 250 } };
    expect(bytesAt(p, at(82))).toBe(300);
    const ratio = (DETAIL_STOPS[at(95)]?.mb ?? 0) / (DETAIL_STOPS[at(87)]?.mb ?? 1);
    expect(bytesAt(p, at(95))).toBeCloseTo(400 * ratio);
  });

  it('compares the recommendation with Balanced on the photos and estimates the folder', () => {
    const photos: PhotoResult[] = [
      { result: at(82), bytes: { [at(82)]: 700_000, [at(87)]: 1_000_000, [at(78)]: 600_000 } },
      // Went up: Q82 was not encoded for it.
      { result: at(87), bytes: { [at(82)]: 2_000_000, [at(87)]: 3_000_000, [at(95)]: 5_000_000 } },
      { result: at(82), bytes: { [at(87)]: 1_000_000, [at(95)]: 2_000_000 } },
    ];
    // n = 3: the largest result, Balanced; the same size as Balanced.
    const same = savings(photos, at(87), 152);
    expect(same).toMatchObject({ atStop: 5_000_000, atBalanced: 5_000_000 });
    expect(savingsText(same, 3)).toEqual({ vs: '', folder: 'For this folder’s 152 photos: ≈242 MB (estimate).' });
    // At Q82: the third photo is estimated.
    const q82 = savings(photos, at(82), 152);
    const est = (1_000_000 * (DETAIL_STOPS[at(82)]?.mb ?? 0)) / (DETAIL_STOPS[at(87)]?.mb ?? 1);
    expect(q82?.atStop).toBeCloseTo(2_700_000 + est);
    expect(q82?.folder?.atBalanced).toBeCloseTo((5_000_000 / 3) * 152);
    const text = savingsText(q82, 3);
    expect(text.vs).toMatch(/^≈32\s%\ssmaller\sthan\sBalanced on your photos$/);
    expect(text.folder).toBe('For this folder’s 152 photos: ≈164 MB instead of ≈242 MB (estimate).');
    expect(savingsText(savings(photos.slice(1, 2), at(95), 1), 1)).toEqual({
      vs: expect.stringMatching(/^≈67\s%\slarger\sthan\sBalanced on this photo$/),
      folder: 'For this folder’s photo: ≈4.8 MB instead of ≈2.9 MB (estimate).',
    });
    // No folder count, no photos.
    expect(savings(photos, at(82), null)?.folder).toBeNull();
    expect(savingsText(savings(photos, at(82), null), 3).folder).toBe('');
    expect(savings([], at(82), 10)).toBeNull();
    expect(savingsText(null, 0)).toEqual({ vs: '', folder: '' });
  });
});
