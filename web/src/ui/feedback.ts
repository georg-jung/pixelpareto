/**
 * Voluntary feedback (a GitHub issue form) and the diagnostics report the
 * user can copy into it. Both are only ever sent by the user: the app
 * fetches nothing, it only links (docs/architecture.md, invariant 7).
 *
 * The report is built from an allowlist of numbers and short enum values.
 * It never contains file or folder names, paths, error messages (they can
 * name files), metadata values (camera, lens, dates, places, profile
 * descriptions) or image content. test/unit/feedback.test.ts checks this.
 */

import type { BatchItem, Phase, PlanSummary, Stats } from '../batch/controller';
import type { Capabilities } from '../capabilities';
import { type Prefs, type Settings, toWireSettings } from '../settings/model';
import type { WasmInfo } from '../worker/protocol';

export const REPO_URL = 'https://github.com/georg-jung/pixelpareto';

/** The beta feedback issue form (.github/ISSUE_TEMPLATE/beta-feedback.yml); its field ids are prefilled. */
export const FEEDBACK_FORM = `${REPO_URL}/issues/new?template=beta-feedback.yml`;

/**
 * A page of the product website (`/technology/`, `/desktop/`, ...), or null
 * when the build has no site (`PP_SITE_URL` empty): then no site links are shown.
 */
export function siteUrl(path: string, site: string = __SITE_URL__): string | null {
  return site ? `${site}${path}` : null;
}

export type BrowserFamily = 'Chrome' | 'Edge' | 'Opera' | 'Firefox' | 'Safari' | 'Other';

/** In order: Edge and Opera also say Chrome, Chrome also says Safari. */
const BROWSERS: readonly [BrowserFamily, RegExp][] = [
  ['Edge', /Edg(?:e|A|iOS)?\/(\d+)/],
  ['Opera', /OPR\/(\d+)/],
  ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/],
  ['Chrome', /(?:Chrome|CriOS)\/(\d+)/],
  ['Safari', /Version\/(\d+).*Safari\//],
];

/** Browser family and major version from the user agent string. */
export function browserFamily(ua: string): { family: BrowserFamily; major: string | null } {
  for (const [family, re] of BROWSERS) {
    const m = ua.match(re);
    if (m) return { family, major: m[1] ?? null };
  }
  return { family: 'Other', major: null };
}

/** Operating system family from the user agent string (no versions). */
export function osFamily(ua: string, mobile: boolean): string {
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && mobile)) return 'iOS/iPadOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X|Macintosh/.test(ua)) return 'macOS';
  if (/Windows/.test(ua)) return 'Windows';
  if (/CrOS/.test(ua)) return 'ChromeOS';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Other';
}

/** The issue form, prefilled with the app version, the settings level and the browser family only. */
export function feedbackUrl(level: Prefs['level'], ua: string): string {
  const q = new URLSearchParams({ version: __APP_VERSION__, level, browser: browserFamily(ua).family });
  return `${FEEDBACK_FORM}&${q.toString()}`;
}

/**
 * Error codes that may appear in the report: the core's (error.rs
 * `Error::code`) and the web app's own. Anything else, e.g. a message or a
 * file name in the code field, becomes "other".
 */
const ERROR_CODES = new Set([
  'unsupported-format',
  'unsupported-tiff',
  'unsupported-color',
  'malformed',
  'too-large',
  'out-of-memory',
  'invalid-settings',
  'metadata',
  'encoder',
  'cancelled',
  'crashed',
  'worker-failed',
  'not-found',
  'read-failed',
  'write-failed',
  'internal',
  'unknown',
]);

/** Values the core reports for the source (decode.rs `format`, `compression_name`). */
const FORMATS = new Set(['TIFF', 'PNG']);
const COMPRESSIONS = new Set(['None', 'LZW', 'Deflate (ZIP)', 'Deflate', 'PackBits', 'JPEG', 'LZMA', 'Zstandard']);

/** A known compression (or the core's "compression #N"), else "other": never free text. */
function compression(v: string): string {
  return COMPRESSIONS.has(v) || /^compression #\d{1,5}$/.test(v) ? v : 'other';
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** "name×3, other×1", sorted by name. */
function counts(values: string[]): string {
  const c = new Map<string, number>();
  for (const v of values) c.set(v, (c.get(v) ?? 0) + 1);
  return [...c.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, n]) => `${k}×${n}`)
    .join(', ');
}

export interface DiagnosticsInput {
  userAgent: string;
  caps: Capabilities;
  /** The engine probe: its info, 'failed', or null while loading / unsupported. */
  engine: WasmInfo | 'failed' | null;
  settings: Settings;
  prefs: Prefs;
  phase: Phase;
  summary: PlanSummary | null;
  items: readonly BatchItem[];
  stats: Stats;
}

/** The plain-text report shown (read-only) before the user copies it. */
export function diagnosticsReport(d: DiagnosticsInput): string {
  const b = browserFamily(d.userAgent);
  const c = d.caps;
  const engine =
    d.engine === 'failed'
      ? 'failed to start'
      : d.engine === null
        ? 'not started'
        : `${d.engine.encoder} · ${d.engine.relaxedSimd ? 'relaxed SIMD build' : d.engine.simd128 ? 'SIMD128 build' : 'scalar build'}`;
  const p = d.prefs;
  const lines = [
    'PixelPareto diagnostics (no file or folder names, paths, metadata values or image content)',
    `app: ${__APP_VERSION__} · ${__GIT_COMMIT__ ? __GIT_COMMIT__.slice(0, 12) : __GIT_MODIFIED__ ? 'local build (modified)' : 'local build'} · built ${__BUILD_DATE__}`,
    `browser: ${b.family}${b.major ? ` ${b.major}` : ''} · ${osFamily(d.userAgent, c.mobile)}${c.mobile ? ' · mobile' : ''}`,
    `capabilities: wasm=${c.wasm} simd=${c.simd} workers=${c.workers} directoryPicker=${c.directoryPicker} dropHandles=${c.dropHandles} cores=${c.hardwareConcurrency ?? '?'} memoryGB=${c.deviceMemory ?? '?'}`,
    `engine: ${engine}`,
    `level: ${p.level} · workers=${p.workers} · existing=${p.existingPolicy} · subfolders=${p.recursive} · sweetSpot=${p.sweetSpot ?? 'none'}${p.sweetSpot !== null ? ` (${p.sweetSpotPhotos ?? 1} photos)` : ''}`,
    `settings: ${JSON.stringify(toWireSettings(d.settings))}`,
    `phase: ${d.phase}`,
  ];
  const s = d.summary;
  if (s) {
    lines.push(
      `plan: toConvert=${s.toConvert} alreadyConverted=${s.alreadyConverted} replacing=${s.replacing} emptyLeftovers=${s.emptyLeftovers} renamed=${s.renamed} ignored=${s.ignored} folders=${s.directories} inputMB=${(s.totalInputBytes / 1e6).toFixed(1)}`,
    );
  }
  const st = d.stats;
  if (st.total > 0) {
    lines.push(
      `result: done=${st.done} failed=${st.failed} skipped=${st.skipped} remaining=${st.remaining} warnings=${st.warnings}`,
    );
    const done = d.items.filter((i) => i.status === 'done');
    const formats = done.map((i) => {
      const r = i.report?.input;
      return r
        ? `${FORMATS.has(r.format) ? r.format : 'other'}-${r.bitsPerSample}bit-${compression(r.compression)}`
        : 'unknown';
    });
    if (formats.length) lines.push(`inputs: ${counts(formats)}`);
    const errors = d.items
      .filter((i) => i.status === 'failed')
      .map((i) => (i.error && ERROR_CODES.has(i.error.code) ? i.error.code : 'other'));
    if (errors.length) lines.push(`errors: ${counts(errors)}`);
    const mp = done.map((i) => ((i.report?.output.width ?? 0) * (i.report?.output.height ?? 0)) / 1e6);
    if (done.length) {
      lines.push(
        `sizes: inputMB=${(st.inputBytesDone / 1e6).toFixed(1)} outputMB=${(st.outputBytesDone / 1e6).toFixed(1)} medianMP=${(median(mp) ?? 0).toFixed(1)} convertedToSrgb=${done.filter((i) => i.report?.color.convertedToSrgb).length}`,
      );
      // Over the whole batch: the controller's figure is a recent window, empty a minute after the run.
      const totalMp = mp.reduce((a, b) => a + b, 0);
      const mpPerS = st.elapsedMs > 0 ? (totalMp / (st.elapsedMs / 1000)).toFixed(2) : '?';
      const stages = ['decode', 'color', 'encode', 'metadata', 'measure'] as const;
      const perStage = stages.map(
        (k) => `${k}=${Math.round(median(done.map((i) => i.report?.timingsMs[k] ?? 0)) ?? 0)}`,
      );
      lines.push(
        `timings: elapsedS=${(st.elapsedMs / 1000).toFixed(1)} MPperS=${mpPerS} medianMs ${perStage.join(' ')}`,
      );
    }
  }
  return lines.join('\n');
}
