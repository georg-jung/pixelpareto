/** Number formatting for sizes, rates and times (always shown in monospace). */

const nf1 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function bytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? nf0.format(v) : nf1.format(v)} ${units[i]}`;
}

export function count(n: number): string {
  return nf0.format(n);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

export function duration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '—';
  // A batch of small files: "0s" reads like nothing happened.
  if (seconds > 0 && seconds < 1) return '<1s';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

export function ms(n: number): string {
  if (n < 1000) return `${nf0.format(n)} ms`;
  return `${nf1.format(n / 1000)} s`;
}

/** Output size relative to input, e.g. "−97.2%". */
export function reduction(input: number, output: number): string {
  if (input <= 0) return '—';
  const r = (1 - output / input) * 100;
  return `${r >= 0 ? '−' : '+'}${nf1.format(Math.abs(r))}%`;
}

export function fixed(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return n.toFixed(digits);
}

export function megapixels(w: number, h: number): string {
  return `${nf1.format((w * h) / 1e6)} MP`;
}
