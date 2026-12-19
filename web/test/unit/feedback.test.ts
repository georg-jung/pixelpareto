import { describe, expect, it } from 'vitest';
import type { BatchItem, Stats } from '../../src/batch/controller';
import { type Capabilities, isMobile } from '../../src/capabilities';
import { defaultPrefs, defaultSettings } from '../../src/settings/model';
import { browserFamily, diagnosticsReport, FEEDBACK_FORM, feedbackUrl, osFamily, siteUrl } from '../../src/ui/feedback';
import type { ConversionReport } from '../../src/worker/protocol';

const UA = {
  chromeMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  edgeWin:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
  safariMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
  iphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  android:
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
};

describe('browser and device detection', () => {
  it('names the browser family and major version', () => {
    expect(browserFamily(UA.chromeMac)).toEqual({ family: 'Chrome', major: '143' });
    expect(browserFamily(UA.edgeWin)).toEqual({ family: 'Edge', major: '143' });
    expect(browserFamily(UA.firefoxLinux)).toEqual({ family: 'Firefox', major: '146' });
    expect(browserFamily(UA.safariMac)).toEqual({ family: 'Safari', major: '26' });
    expect(browserFamily('curl/8')).toEqual({ family: 'Other', major: null });
    expect(osFamily(UA.chromeMac, false)).toBe('macOS');
    expect(osFamily(UA.edgeWin, false)).toBe('Windows');
    expect(osFamily(UA.android, true)).toBe('Android');
    expect(osFamily(UA.iphone, true)).toBe('iOS/iPadOS');
    // iPadOS Safari reports a Mac.
    expect(osFamily(UA.safariMac, true)).toBe('iOS/iPadOS');
  });

  it('tells phones and tablets from computers', () => {
    expect(isMobile({ userAgent: UA.chromeMac, maxTouchPoints: 0 })).toBe(false);
    expect(isMobile({ userAgent: UA.edgeWin, maxTouchPoints: 10 })).toBe(false);
    expect(isMobile({ userAgent: UA.android })).toBe(true);
    expect(isMobile({ userAgent: UA.iphone })).toBe(true);
    // iPadOS: a "Mac" with a touch screen.
    expect(isMobile({ userAgent: UA.safariMac, maxTouchPoints: 5 })).toBe(true);
    expect(isMobile({ userAgent: UA.chromeMac, userAgentData: { mobile: true } })).toBe(true);
  });
});

describe('site links', () => {
  it('are absent without a site origin, and point into the site with one', () => {
    expect(siteUrl('/compare/', '')).toBeNull();
    expect(siteUrl('/compare/', 'https://example.test')).toBe('https://example.test/compare/');
  });
});

describe('feedback link', () => {
  it('prefills only the version, the level and the browser family', () => {
    const url = new URL(feedbackUrl('photographer', UA.edgeWin));
    expect(url.href.startsWith(FEEDBACK_FORM)).toBe(true);
    expect(url.origin).toBe('https://github.com');
    expect([...url.searchParams.keys()].sort()).toEqual(['browser', 'level', 'template', 'version']);
    expect(url.searchParams.get('template')).toBe('beta-feedback.yml');
    expect(url.searchParams.get('level')).toBe('photographer');
    expect(url.searchParams.get('browser')).toBe('Edge');
    expect(url.searchParams.get('version')).toBe(__APP_VERSION__);
  });
});

// ------------------------------------------------------------ diagnostics

/** Things a report must never contain: names, paths, metadata values, messages. */
const SECRETS = [
  'Smith-Wedding',
  'Clients',
  'Secret Folder',
  'IMG_0042',
  'Canon EOS R5 #123456',
  'RF 50mm F1.2 SN 98765',
  '2026:06:01 14:03:22',
  'Jane Doe Display Calibration',
  'Berlin',
  '/Users/',
  'C:\\Users',
];

const caps: Capabilities = {
  wasm: true,
  simd: true,
  workers: true,
  directoryPicker: true,
  dropHandles: true,
  hardwareConcurrency: 10,
  deviceMemory: 8,
  mobile: false,
};

function report(i: number, compression = 'None'): ConversionReport {
  return {
    input: {
      format: 'TIFF',
      compression,
      bitsPerSample: 16,
      colorModel: 'rgb',
      alphaFlattened: false,
      warnings: ['Berlin: something about Smith-Wedding'],
      width: 6000,
      height: 4000,
      orientation: 1,
      bytes: 144_000_000,
    },
    output: {
      width: 6000,
      height: 4000,
      bytes: 3_800_000,
      encode: { quality: 87, chroma: '444', progressive: 'standard', effort: 'balanced', adaptiveQuantization: true },
      trellis: 'legacy',
      adaptiveQuantizationApplied: false,
    },
    color: {
      source: 'Jane Doe Display Calibration',
      output: 'Jane Doe Display Calibration',
      convertedToSrgb: false,
      embeddedProfile: 'Jane Doe Display Calibration',
      warnings: [],
    },
    metadata: {
      captureTime: '2026:06:01 14:03:22',
      camera: 'Canon EOS R5 #123456',
      lens: 'RF 50mm F1.2 SN 98765',
      written: ['Berlin'],
      removed: ['GPS'],
      warnings: ['C:\\Users\\jane\\Secret Folder'],
      sourceHadLocation: true,
      locationWritten: false,
    },
    metrics: null,
    timingsMs: { decode: 100 + i, color: 5, encode: 900, metadata: 2, measure: 0 },
    warnings: ['IMG_0042 looked odd'],
  };
}

function item(id: number, status: BatchItem['status'], extra: Partial<BatchItem> = {}): BatchItem {
  return {
    id,
    dir: ['Clients', 'Smith-Wedding'],
    input: `IMG_004${id}.tif`,
    output: `IMG_004${id}.jpg`,
    action: 'write',
    emptyLeftover: false,
    downloadName: `Clients_Smith-Wedding_IMG_004${id}.jpg`,
    inputBytes: 144_000_000,
    status,
    stage: -1,
    fraction: 0,
    error: null,
    skipReason: null,
    report: null,
    outputBytes: 0,
    attempts: 1,
    startedAt: 0,
    finishedAt: 0,
    ...extra,
  };
}

const stats: Stats = {
  total: 4,
  done: 2,
  failed: 2,
  skipped: 0,
  remaining: 0,
  active: 0,
  // Long after the run: the recent-window throughput is gone.
  mpPerSecond: null,
  filesPerMinute: 30,
  etaSeconds: null,
  inputBytesDone: 288_000_000,
  outputBytesDone: 7_600_000,
  inputBytesRemaining: 0,
  progress: 1,
  avgSsimulacra2: null,
  avgPsnr: null,
  measured: 0,
  warnings: 2,
  elapsedMs: 4200,
};

describe('diagnostics report', () => {
  const text = diagnosticsReport({
    userAgent: UA.chromeMac.replace('Macintosh', 'Macintosh; /Users/jane'),
    caps,
    engine: { version: '0.1.0', encoder: 'zenjpeg 0.9', simd128: true, relaxedSimd: true },
    settings: { ...defaultSettings(), quality: 82 },
    prefs: { ...defaultPrefs(), level: 'photographer', sweetSpot: 82, sweetSpotPhotos: 3 },
    phase: 'finished',
    summary: {
      directories: 2,
      toConvert: 4,
      alreadyConverted: 1,
      replacing: 0,
      emptyLeftovers: 0,
      renamed: 0,
      ignored: 3,
      totalInputBytes: 576_000_000,
    },
    items: [
      item(0, 'done', { report: report(0), outputBytes: 3_800_000 }),
      item(1, 'done', { report: report(1, 'Deflate (ZIP)'), outputBytes: 3_800_000 }),
      item(4, 'done', { report: report(4, 'compression #9 Jane'), outputBytes: 3_800_000 }),
      // The worker's catch-all for unexpected exceptions.
      item(5, 'failed', { error: { code: 'internal', message: 'TypeError in IMG_0042' } }),
      item(2, 'failed', {
        error: { code: 'write-failed', message: 'C:\\Users\\jane\\Secret Folder\\IMG_0042.jpg is locked' },
      }),
      // Only known error codes are copied: a file-name-shaped "code" is not.
      item(3, 'failed', { error: { code: 'IMG_0042.tif', message: '/Users/jane/Clients' } }),
    ],
    stats,
  });

  it('contains no names, paths, metadata values or messages', () => {
    for (const s of SECRETS) expect(text, s).not.toContain(s);
  });

  it('contains what helps with a bug report', () => {
    expect(text).toContain(`app: ${__APP_VERSION__}`);
    expect(text).toContain('browser: Chrome 143 · macOS');
    expect(text).toContain('directoryPicker=true');
    expect(text).toContain('engine: zenjpeg 0.9 · relaxed SIMD build');
    expect(text).toContain('level: photographer');
    expect(text).toContain('sweetSpot=82 (3 photos)');
    expect(text).toContain('"quality":82');
    expect(text).toContain('plan: toConvert=4 alreadyConverted=1');
    expect(text).toContain('result: done=2 failed=2');
    // Known compressions as the core names them; anything else is "other".
    expect(text).toContain('inputs: TIFF-16bit-Deflate (ZIP)×1, TIFF-16bit-None×1, TIFF-16bit-other×1');
    expect(text).toContain('errors: internal×1, other×1, write-failed×1');
    expect(text).toContain('medianMP=24.0');
    expect(text).toContain('medianMs decode=101 color=5 encode=900');
    // Whole-batch throughput: 3 × 24 MP in 4.2 s.
    expect(text).toContain('MPperS=17.14');
  });
});
