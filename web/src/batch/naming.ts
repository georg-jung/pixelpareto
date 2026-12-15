/**
 * Output file naming for one directory: an exact port of
 * crates/pixelpareto-core/src/naming.rs. Both implementations are tested
 * against testdata/naming-cases.json; read the Rust module docs for the
 * rules. Keep the two in lockstep.
 */

/** Suffix of temporary files written while a JPEG is incomplete. */
export const PARTIAL_SUFFIX = '.pixelpareto-partial';

export type ExistingPolicy = 'skip' | 'keepBoth' | 'replace';

export type Planned =
  /** Write `output` (a new file). */
  | { action: 'write'; input: string; output: string }
  /** Overwrite the existing JPEG `output`. */
  | { action: 'replace'; input: string; output: string }
  /** Do nothing: `output` already exists. */
  | { action: 'skip'; input: string; output: string };

/** Collision key: NFC + full Unicode lowercase. */
export function key(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/**
 * Rust compares `String`s by their UTF-8 bytes, which is the same as comparing
 * Unicode code points. JavaScript's default comparison uses UTF-16 code units,
 * which differs for astral characters vs. U+E000–U+FFFF.
 */
export function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const ca = ia.next();
    const cb = ib.next();
    if (ca.done) return cb.done ? 0 : -1;
    if (cb.done) return 1;
    const pa = ca.value.codePointAt(0) as number;
    const pb = cb.value.codePointAt(0) as number;
    if (pa !== pb) return pa < pb ? -1 : 1;
  }
}

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** Is this file name a convertible input? */
export function isInput(name: string): boolean {
  if (name.startsWith('.')) return false;
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  const stemPart = name.slice(0, dot);
  const ext = asciiLower(name.slice(dot + 1));
  return stemPart.length > 0 && (ext === 'tif' || ext === 'tiff' || ext === 'png');
}

/**
 * Is this one of our partial-output files? Only the exact shape our writers
 * create counts, because stale partials are deleted:
 * `.<output>.<token>-<n>.pixelpareto-partial` with a JPEG `<output>`
 * (non-empty stem, not starting with `.`, `.jpg` in any case), a 1–32
 * character alphanumeric `<token>` and a 1–20 digit `<n>`. Same rule as
 * naming.rs; shared vectors in testdata/partial-cases.json.
 */
export function isPartial(name: string): boolean {
  if (!name.startsWith('.') || !name.endsWith(PARTIAL_SUFFIX)) return false;
  const rest = name.slice(1, name.length - PARTIAL_SUFFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot < 0) return false;
  const output = rest.slice(0, dot);
  const writer = rest.slice(dot + 1);
  const dash = writer.lastIndexOf('-');
  if (dash < 0) return false;
  const token = writer.slice(0, dash);
  const n = writer.slice(dash + 1);
  return (
    output.length > 4 &&
    asciiLower(output.slice(-4)) === '.jpg' &&
    !output.startsWith('.') &&
    /^[0-9A-Za-z]{1,32}$/.test(token) &&
    /^[0-9]{1,20}$/.test(n)
  );
}

/**
 * `.<name>.pixelpareto-partial`: internal helper of writerPartialName, which
 * appends the writer part that isPartial requires.
 */
export function partialName(output: string): string {
  return `.${output}${PARTIAL_SUFFIX}`;
}

/** Longest file name component we create, in UTF-8 bytes (most file systems allow 255). */
export const MAX_COMPONENT_BYTES = 240;

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** FNV-1a 32-bit, hex: a short stable stand-in for long names. */
export function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(s)) {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * Per-writer temporary name: `.<output>.<token>-<n>.pixelpareto-partial`, as
 * the CLI does, so concurrent writers never share a partial. Falls back to a
 * hashed stem when the name would exceed MAX_COMPONENT_BYTES.
 */
export function writerPartialName(output: string, token: string, n: number): string {
  const full = partialName(`${output}.${token}-${n}`);
  if (utf8Length(full) <= MAX_COMPONENT_BYTES) return full;
  return partialName(`pp-${shortHash(output)}.jpg.${token}-${n}`);
}

function stem(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? name : name.slice(0, dot);
}

function numbered(baseStem: string, n: number): string {
  return `${baseStem} (${n}).jpg`;
}

/**
 * Plan outputs for the files of one directory.
 *
 * `names` are *all* entry names in the directory (inputs, existing JPEGs,
 * anything else). Returns one entry per input, sorted by input name.
 */
export function plan(
  names: readonly string[],
  policy: ExistingPolicy,
  /**
   * Names of subdirectories (an extension over naming.rs): they occupy an
   * output name but can never be skipped or replaced, so a clash always
   * gets the next free number.
   */
  occupiedDirs: readonly string[] = [],
): Planned[] {
  const inputs = [...new Set(names.filter(isInput))].sort(compareCodePoints);

  // Existing entries by key, keeping the actual name (first in byte order).
  const existing = new Map<string, string>();
  const sortedNames = names.filter((n) => !isPartial(n)).sort(compareCodePoints);
  for (const n of sortedNames) {
    const k = key(n);
    if (!existing.has(k)) existing.set(k, n);
  }

  // Rule 3: inputs sharing a base output key keep their full name.
  const baseCount = new Map<string, number>();
  for (const i of inputs) {
    const k = key(`${stem(i)}.jpg`);
    baseCount.set(k, (baseCount.get(k) ?? 0) + 1);
  }

  const dirKeys = new Set(occupiedDirs.map(key));
  const claimed = new Set<string>();
  const out: Planned[] = [];
  for (const input of inputs) {
    const base = `${stem(input)}.jpg`;
    const desiredStem = (baseCount.get(key(base)) ?? 0) > 1 ? input : stem(input);

    // Rule 4: deterministic numbering among this batch's own outputs
    // (and, web extension, around directories of the same name).
    let candidate = `${desiredStem}.jpg`;
    let n = 2;
    while (claimed.has(key(candidate)) || dirKeys.has(key(candidate))) {
      candidate = numbered(desiredStem, n);
      n += 1;
    }

    // Rule 5: existing files. Skip/Replace name the existing file itself.
    let planned: Planned;
    const actual = existing.get(key(candidate));
    if (actual === undefined) {
      planned = { action: 'write', input, output: candidate };
    } else if (policy === 'skip') {
      planned = { action: 'skip', input, output: actual };
    } else if (policy === 'replace') {
      planned = { action: 'replace', input, output: actual };
    } else {
      while (existing.has(key(candidate)) || claimed.has(key(candidate)) || dirKeys.has(key(candidate))) {
        candidate = numbered(desiredStem, n);
        n += 1;
      }
      planned = { action: 'write', input, output: candidate };
    }
    claimed.add(key(planned.output));
    out.push(planned);
  }
  return out;
}
