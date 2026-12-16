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

import type { Settings } from '../settings/model';
import { applyStop, DETAIL_STOPS, type DetailStop, sizeText, vsBalanced } from '../settings/presets';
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
 * What a stop is compared with: the panel's settings (metadata, color, AQ)
 * at the stop, with the effort and progressive mode the typical sizes were
 * measured with.
 */
export function stopSettings(panel: Settings, stop: number): Settings {
  return { ...applyStop(panel, stop), effort: 'balanced', progressive: 'standard', measure: 'off' };
}

// ------------------------------------------------------------ reveal

function stop(i: number): DetailStop {
  return DETAIL_STOPS[i] as DetailStop;
}

/** "Balanced" for the named stops, "Q82" for the others. */
export function stopLabel(i: number): string {
  const d = stop(i);
  return d.preset ? d.name : `Q${d.quality}`;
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
  /** "≈3.8 MB per 24 MP photo". */
  size: string;
  /** "38 % smaller than Balanced", "" for Balanced. */
  vs: string;
}

export function resultText(i: number): ResultText {
  const d = stop(i);
  return {
    name: stopLabel(i),
    detail: d.preset ? `Quality ${d.quality}` : d.name,
    size: `${sizeText(d.mb)} per 24 MP photo`,
    vs: vsBalanced(d.mb),
  };
}
