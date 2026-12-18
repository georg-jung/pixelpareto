/**
 * "Find your sweet spot": a blind A/B staircase over the Photographer's
 * size & detail stops (docs/ux.md, docs/decisions.md #19). No DOM, so the
 * flow and the texts of the reveal are unit-tested.
 *
 * Round 1 compares Q82 and Balanced (Q87). Preferring Balanced goes up
 * (round 2: Balanced vs. Extra detail, Q95); no visible difference or
 * preferring Q82 goes down (round 2: Smaller files, Q78, vs. Q82). Round 2
 * picks the larger stop only if it was preferred, otherwise the smaller:
 * the smallest JPEG the photographer is happy with.
 */

import { MAX_SWEET_SPOT_PHOTOS, type Settings } from '../settings/model';
import { applyStop, DETAIL_STOPS, type DetailStop, sizeText, stopLabel, typicalMb } from '../settings/presets';
import * as fmt from './format';

export type Answer = 'a' | 'same' | 'b';

/** Two stops (indices into DETAIL_STOPS), the smaller first. */
export type Pair = readonly [number, number];

export interface Round {
  pair: Pair;
  /** The side of the pair shown as A (0: the smaller stop); B is the other. */
  a: 0 | 1;
  answer: Answer | null;
}

export interface SweetSpot {
  rounds: Round[];
  /** The chosen stop once both rounds are answered. */
  result: number | null;
}

/** 0 ≤ random() < 1, like Math.random (injected by the unit tests). */
export type Random = () => number;

function stopAt(quality: number): number {
  const i = DETAIL_STOPS.findIndex((d) => d.quality === quality);
  if (i < 0) throw new Error(`no detail stop at Q${quality}`);
  return i;
}

export const FIRST_PAIR: Pair = [stopAt(82), stopAt(87)];
export const UPPER_PAIR: Pair = [stopAt(87), stopAt(95)];
export const LOWER_PAIR: Pair = [stopAt(78), stopAt(82)];

function round(pair: Pair, random: Random): Round {
  return { pair, a: random() < 0.5 ? 0 : 1, answer: null };
}

/** The stops shown as A and B. */
export function sides(r: Round): { a: number; b: number } {
  return { a: r.pair[r.a], b: r.pair[1 - r.a] as number };
}

/** The stop the answer prefers; null for "no visible difference" or no answer yet. */
export function preferred(r: Round): number | null {
  if (r.answer === null || r.answer === 'same') return null;
  const s = sides(r);
  return r.answer === 'a' ? s.a : s.b;
}

export function start(random: Random): SweetSpot {
  return { rounds: [round(FIRST_PAIR, random)], result: null };
}

/** Answer the current round: round 1 leads to round 2, round 2 to the result. */
export function answer(s: SweetSpot, a: Answer, random: Random): SweetSpot {
  const last = s.rounds[s.rounds.length - 1];
  if (s.result !== null || !last) return s;
  const done: Round = { ...last, answer: a };
  const rounds = [...s.rounds.slice(0, -1), done];
  const larger = preferred(done) === done.pair[1];
  if (rounds.length === 1) {
    return { rounds: [...rounds, round(larger ? UPPER_PAIR : LOWER_PAIR, random)], result: null };
  }
  return { rounds, result: larger ? done.pair[1] : done.pair[0] };
}

/**
 * What a stop is compared with: exactly what a batch writes after "Use my sweet spot"
 * (applyStop: the stop's quality, chroma auto, target off) with everything
 * else from the panel (effort, progressive mode, color, metadata).
 * Measurement is off: it never changes the JPEG.
 */
export function stopSettings(panel: Settings, stop: number): Settings {
  return { ...applyStop(panel, stop), measure: 'off' };
}

// ------------------------------------------------------------ reveal

function stop(i: number): DetailStop {
  return DETAIL_STOPS[i] as DetailStop;
}

const CHOICE: Record<Answer, string> = {
  a: 'You preferred A.',
  same: 'You saw no visible difference.',
  b: 'You preferred B.',
};

/**
 * "Round 1: A was Balanced (1.2 MB), B was Q82 (980 KB). You preferred A."
 * `bytes` holds this photo's JPEG size per stop of the pair, smaller first.
 */
export function roundText(n: number, r: Round, bytes: readonly [number, number]): string {
  const side = (k: 0 | 1) => `${stopLabel(r.pair[k])} (${fmt.bytes(bytes[k])})`;
  const b = (1 - r.a) as 0 | 1;
  return `Round ${n}: A was ${side(r.a)}, B was ${side(b)}. ${r.answer ? CHOICE[r.answer] : ''}`.trim();
}

export interface ResultText {
  /** "Balanced" or "Q82". */
  name: string;
  /** "Quality 87" for the named stops; where the others lie ("Between Smaller files and Balanced"). */
  detail: string;
  /** "≈3.8 MB per 24 MP photo"; "" when the settings are not the ones the sizes were measured with. */
  size: string;
  /** Where it is saved: offered next to the presets, or a tag on the preset it equals. */
  saved: string;
}

/** The result `i` as compared with `settings` (stopSettings): typical sizes only where typicalMb has them. */
export function resultText(i: number, settings: Settings): ResultText {
  const d = stop(i);
  const mb = typicalMb(settings);
  return {
    name: stopLabel(i),
    detail: d.preset ? `Quality ${d.quality}` : d.name,
    size: mb === null ? '' : `${sizeText(mb)} per 24 MP photo`,
    saved: d.preset
      ? `Saved as “Your sweet spot”: Simple marks ${stopLabel(i)} with it.`
      : 'Saved as “Your sweet spot”: Simple offers it next to the presets.',
  };
}

// ------------------------------------------------------------ calibration over several photos

/** A finished photo: its result and the JPEG size of every stop encoded for it in its rounds. */
export interface PhotoResult {
  result: number;
  /** Bytes per stop index; always has Q82 and Balanced (round 1). */
  bytes: Readonly<Record<number, number>>;
}

/**
 * The next photo (index in the plan's order) for the calibration: a spread
 * over the folder. Of the MAX_SWEET_SPOT_PHOTOS evenly spaced slots (the
 * middles of equal parts of the list), the one whose nearest used photo is
 * farthest away, the earlier slot on a tie; once each slot has a used
 * photo on it, the unused photo farthest from the used ones. Null when
 * every photo is used.
 */
export function nextPhoto(count: number, used: readonly number[]): number | null {
  const taken = new Set(used);
  const free = Array.from({ length: count }, (_, i) => i).filter((i) => !taken.has(i));
  if (free.length === 0) return null;
  const k = Math.min(MAX_SWEET_SPOT_PHOTOS, count);
  const slots = Array.from({ length: k }, (_, i) => Math.floor(((i + 0.5) * count) / k));
  const gap = (i: number) => Math.min(Infinity, ...used.map((u) => Math.abs(u - i)));
  const farthest = (xs: number[]) => xs.reduce((best, x) => (gap(x) > gap(best) ? x : best));
  const slot = farthest(slots);
  return taken.has(slot) ? farthest(free) : slot;
}

export interface Recommendation {
  /** The recommended stop. */
  stop: number;
  /** The stop preferred on the one photo it is not enough for, or null (enough on all). */
  above: number | null;
}

/**
 * The stop for the whole calibration from the photos' results: the largest
 * (enough on every photo) up to 4 photos; at 5 photos one exception is
 * allowed, so it is the second largest.
 */
export function recommend(results: readonly number[]): Recommendation {
  const desc = [...results].sort((a, b) => b - a);
  const stop = (desc.length >= MAX_SWEET_SPOT_PHOTOS ? desc[1] : desc[0]) ?? -1;
  const top = desc[0] ?? -1;
  return { stop, above: top > stop ? top : null };
}

/**
 * "Enough on both photos (2 of up to 5)." / "Enough on 4 of 5 photos; on
 * one you preferred Balanced." `max` is how many photos the calibration
 * can take in this folder; with 1 there is no count.
 */
export function coverageText(r: Recommendation, n: number, max: number): string {
  if (r.above !== null) return `Enough on ${n - 1} of ${n} photos; on one you preferred ${stopLabel(r.above)}.`;
  const on = n === 1 ? 'this photo' : n === 2 ? 'both photos' : `all ${n} photos`;
  const of = max <= 1 ? '' : ` (${n} of ${n < max ? 'up to ' : ''}${max})`;
  return `Enough on ${on}${of}.`;
}

const BALANCED = stopAt(87);

/**
 * A photo's JPEG size at stop `at`: as encoded in its rounds, else estimated
 * from its Balanced size by the ratio of the typical sizes (DETAIL_STOPS,
 * measured at Optimized speed; used at any speed).
 */
function bytesAt(p: PhotoResult, at: number): number {
  const own = p.bytes[at];
  if (own !== undefined) return own;
  return ((p.bytes[BALANCED] ?? 0) * stop(at).mb) / stop(BALANCED).mb;
}

export interface Savings {
  /** Summed sizes on the tested photos at the stop and at Balanced. */
  atStop: number;
  atBalanced: number;
  /** The same per tested photo times the photos the batch will write; null unless there are more of those. */
  folder: { count: number; atStop: number; atBalanced: number } | null;
}

/** What `stop` writes on the tested photos against Balanced, and estimated for the `toConvert` photos of the plan. */
export function savings(photos: readonly PhotoResult[], stop: number, toConvert: number): Savings | null {
  if (photos.length === 0) return null;
  const sum = (s: number) => photos.reduce((t, p) => t + bytesAt(p, s), 0);
  const atStop = sum(stop);
  const atBalanced = sum(BALANCED);
  if (!(atBalanced > 0)) return null;
  const per = (x: number) => (x / photos.length) * toConvert;
  return {
    atStop,
    atBalanced,
    folder: toConvert > photos.length ? { count: toConvert, atStop: per(atStop), atBalanced: per(atBalanced) } : null,
  };
}

/**
 * "≈31 % smaller than Balanced on your photos" (no-break spaces, like
 * vsBalanced; "on this photo" for one) and "For the 152 photos to convert:
 * ≈106 MB instead of ≈152 MB (estimate)."; "" where there is nothing to say.
 */
export function savingsText(s: Savings | null, n: number): { vs: string; folder: string } {
  if (!s) return { vs: '', folder: '' };
  const pct = Math.round((s.atStop / s.atBalanced - 1) * 100);
  const on = n === 1 ? 'on this photo' : 'on your photos';
  const vs =
    pct === 0 ? '' : `≈${Math.abs(pct)}\u00a0%\u00a0${pct < 0 ? 'smaller' : 'larger'}\u00a0than\u00a0Balanced ${on}`;
  const f = s.folder;
  if (!f) return { vs, folder: '' };
  const [atStop, atBalanced] = [f.atStop, f.atBalanced].map((b) => fmt.bytes(Math.round(b)));
  const instead = pct === 0 || atStop === atBalanced ? '' : ` instead of ≈${atBalanced}`;
  return { vs, folder: `For the ${fmt.count(f.count)} photos to convert: ≈${atStop}${instead} (estimate).` };
}

/**
 * "Preparing A and B for round 1…"; from the second photo of the
 * calibration on "…for photo 2, round 1…"; " at your speed setting" when
 * encoding at another speed than the default (it may take longer).
 */
export function preparingText(photo: number, round: number, otherSpeed: boolean): string {
  const what = photo > 1 ? `photo ${photo}, round ${round}` : `round ${round}`;
  return `Preparing A and B for ${what}${otherSpeed ? ' at your speed setting' : ''}…`;
}
