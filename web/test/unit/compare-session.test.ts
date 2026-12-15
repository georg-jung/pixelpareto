import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings, type Settings } from '../../src/settings/model';
import {
  applyCompare,
  CompareSession,
  ENCODE_DEBOUNCE_MS,
  pickCompare,
  type SessionState,
} from '../../src/ui/compare-session';
import type { CompareBackend, Encoded, Outcome, Rendered } from '../../src/worker/compare-client';
import type { ConversionReport, Metrics, PreviewInfo } from '../../src/worker/protocol';

type Kind = 'open' | 'encode' | 'measure' | 'render';

interface Call {
  kind: Kind;
  arg: unknown;
  resolve(o: Outcome<unknown>): void;
}

/** A backend whose requests stay pending until the test resolves them. */
class FakeBackend implements CompareBackend {
  calls: Call[] = [];
  terminated = false;

  private call<T>(kind: Kind, arg: unknown): Promise<Outcome<T>> {
    return new Promise((resolve) => {
      this.calls.push({ kind, arg, resolve: resolve as (o: Outcome<unknown>) => void });
    });
  }
  open(_input: Blob, color: Settings['color']) {
    return this.call<PreviewInfo>('open', color);
  }
  encode(settings: Settings) {
    return this.call<Encoded>('encode', settings);
  }
  measure() {
    return this.call<Metrics>('measure', null);
  }
  render(slot: string) {
    return this.call<Rendered>('render', slot);
  }
  terminate() {
    this.terminated = true;
    for (const c of this.calls) c.resolve({ ok: false, cancelled: true, code: 'cancelled', message: '' });
  }
  /** The oldest pending call of this kind. */
  take(kind: Kind): Call {
    const i = this.calls.findIndex((c) => c.kind === kind);
    if (i < 0) throw new Error(`no pending ${kind}; have ${this.calls.map((c) => c.kind).join(',')}`);
    return this.calls.splice(i, 1)[0] as Call;
  }
  pending(kind: Kind): number {
    return this.calls.filter((c) => c.kind === kind).length;
  }
}

const info: PreviewInfo = {
  width: 40,
  height: 30,
  bitsPerSample: 16,
  displayConverted: false,
  warnings: [],
};

function report(quality: number, metrics: Metrics | null = null): ConversionReport {
  return {
    output: { bytes: 1000 + quality, encode: { quality } },
    input: { bytes: 99999 },
    metrics,
  } as unknown as ConversionReport;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('comparison session', () => {
  let backends: FakeBackend[];
  let states: SessionState[];
  let session: CompareSession;
  const latest = () => backends[backends.length - 1] as FakeBackend;
  const settings = (q: number, patch: Partial<Settings> = {}): Settings => ({
    ...defaultSettings(),
    quality: q,
    ...patch,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    backends = [];
    states = [];
    session = new CompareSession({
      backend: () => {
        const b = new FakeBackend();
        backends.push(b);
        return b;
      },
      settings: settings(90),
      onChange: (s) => states.push({ ...s }),
    });
  });
  afterEach(() => vi.useRealTimers());

  async function openAndFinish(q = 90): Promise<void> {
    void session.open(new Blob(['x']));
    await flush();
    latest().take('open').resolve({ ok: true, value: info });
    await flush();
    latest()
      .take('encode')
      .resolve({ ok: true, value: { report: report(q) } });
    await flush();
    latest()
      .take('measure')
      .resolve({ ok: true, value: { psnr: 40, ssimulacra2: 85 } });
    await flush();
  }

  it('opens, encodes, then measures, showing the size before the metrics', async () => {
    void session.open(new Blob(['x']));
    await flush();
    expect(session.state.phase).toBe('opening');
    const open = latest().take('open');
    expect(open.arg).toBe('preserve');
    open.resolve({ ok: true, value: info });
    await flush();
    expect(session.state.phase).toBe('encoding');
    expect(session.state.sourceGeneration).toBe(1);
    latest()
      .take('encode')
      .resolve({ ok: true, value: { report: report(90) } });
    await flush();
    expect(session.state.phase).toBe('measuring');
    expect(session.state.report?.output.bytes).toBe(1090);
    expect(session.state.report?.metrics).toBeNull();
    expect(session.state.jpegGeneration).toBeGreaterThan(0);
    latest()
      .take('measure')
      .resolve({ ok: true, value: { psnr: 40, ssimulacra2: 85 } });
    await flush();
    expect(session.state.phase).toBe('ready');
    expect(session.state.report?.metrics?.ssimulacra2).toBe(85);
    expect(session.state.encodedSettings?.quality).toBe(90);
  });

  it('debounces changes into one encode with the latest settings', async () => {
    await openAndFinish();
    session.update(settings(80));
    session.update(settings(70));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS - 1);
    await flush();
    session.update(settings(60));
    expect(session.state.phase).toBe('encoding');
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS - 1);
    await flush();
    expect(latest().pending('encode')).toBe(0);
    vi.advanceTimersByTime(1);
    await flush();
    expect(latest().pending('encode')).toBe(1);
    expect((latest().take('encode').arg as Settings).quality).toBe(60);
    expect(backends).toHaveLength(1);
  });

  it('shows but does not measure an encode for older settings, and lets a plain encode finish', async () => {
    await openAndFinish();
    session.update(settings(80));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    const old = latest().take('encode');
    session.update(settings(70));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    // No restart for a plain encode; the new request queues behind it.
    expect(backends).toHaveLength(1);
    expect(backends[0]?.terminated).toBe(false);
    const gen = session.state.jpegGeneration;
    old.resolve({ ok: true, value: { report: report(80) } });
    await flush();
    // The worker's pixels are now Q80: report and generation follow them.
    expect(session.state.report?.output.encode.quality).toBe(80);
    expect(session.state.encodedSettings?.quality).toBe(80);
    expect(session.state.jpegGeneration).toBe(gen + 1);
    expect(session.state.phase).toBe('encoding');
    expect(latest().pending('measure')).toBe(0);
    latest()
      .take('encode')
      .resolve({ ok: true, value: { report: report(70) } });
    await flush();
    expect(session.state.report?.output.encode.quality).toBe(70);
    expect(session.state.encodedSettings?.quality).toBe(70);
  });

  it('abandons a running measurement by replacing the worker', async () => {
    await openAndFinish();
    session.update(settings(80));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    latest()
      .take('encode')
      .resolve({ ok: true, value: { report: report(80) } });
    await flush();
    expect(session.state.phase).toBe('measuring');
    const first = latest();
    session.update(settings(70));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    expect(first.terminated).toBe(true);
    expect(backends).toHaveLength(2);
    // The JPEG layers wait for the new worker's encode.
    expect(session.state.jpegReady).toBe(false);
    // The new worker opens the same photo, then encodes the newest settings.
    latest().take('open').resolve({ ok: true, value: info });
    await flush();
    latest()
      .take('encode')
      .resolve({ ok: true, value: { report: report(70) } });
    await flush();
    expect(session.state.jpegReady).toBe(true);
  });

  it('abandons a running target search the same way', async () => {
    await openAndFinish();
    session.update(settings(80, { targetSsimulacra2: 80 }));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    expect(latest().pending('encode')).toBe(1);
    session.update(settings(80, { targetSsimulacra2: 85 }));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    expect(backends).toHaveLength(2);
    latest().take('open').resolve({ ok: true, value: info });
    await flush();
    // Target mode reports metrics from its search: no separate measurement.
    latest()
      .take('encode')
      .resolve({ ok: true, value: { report: report(77, { psnr: 41, ssimulacra2: 85.2 }) } });
    await flush();
    expect(session.state.phase).toBe('ready');
    expect(latest().pending('measure')).toBe(0);
  });

  it('an older request finishing does not hide a newer target search from the restart rule', async () => {
    await openAndFinish();
    session.update(settings(80));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    const plain = latest().take('encode');
    session.update(settings(80, { targetSsimulacra2: 80 }));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    plain.resolve({ ok: true, value: { report: report(80) } });
    await flush();
    // The target search is queued/running; a change must abandon it.
    session.update(settings(80, { targetSsimulacra2: 85 }));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    expect(backends).toHaveLength(2);
  });

  it('replaces a worker that failed as a whole on the next change', async () => {
    await openAndFinish();
    session.update(settings(80));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    latest().take('encode').resolve({ ok: false, cancelled: false, code: 'worker-failed', message: 'gone' });
    await flush();
    expect(session.state.phase).toBe('error');
    session.update(settings(70));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    expect(backends).toHaveLength(2);
    latest().take('open').resolve({ ok: true, value: info });
    await flush();
    expect((latest().take('encode').arg as Settings).quality).toBe(70);
  });

  it('reports failures, and ignores cancellations', async () => {
    await openAndFinish();
    session.update(settings(80));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    latest().take('encode').resolve({ ok: false, cancelled: true, code: 'cancelled', message: '' });
    await flush();
    expect(session.state.phase).toBe('encoding');
    session.update(settings(70));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    latest().take('encode').resolve({ ok: false, cancelled: false, code: 'crashed', message: 'boom' });
    await flush();
    expect(session.state.phase).toBe('error');
    expect(session.state.error).toEqual({ code: 'crashed', message: 'boom' });
  });

  it('takes new image info when the color handling changed', async () => {
    await openAndFinish();
    const gen = session.state.sourceGeneration;
    session.update(settings(90, { color: 'convertToSrgb' }));
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS);
    await flush();
    const converted = { ...info, displayConverted: true };
    latest()
      .take('encode')
      .resolve({ ok: true, value: { report: report(90), info: converted } });
    await flush();
    expect(session.state.info?.displayConverted).toBe(true);
    expect(session.state.sourceGeneration).toBe(gen + 1);
  });

  it('closing terminates the worker and stops timers', async () => {
    await openAndFinish();
    session.update(settings(50));
    session.close();
    vi.advanceTimersByTime(ENCODE_DEBOUNCE_MS * 2);
    await flush();
    expect(latest().terminated).toBe(true);
    expect(latest().pending('encode')).toBe(0);
  });
});

describe('apply to batch', () => {
  it('changes only the settings the comparison controls', () => {
    const base: Settings = {
      ...defaultSettings(),
      measure: 'full',
      metadata: { ...defaultSettings().metadata, location: true },
    };
    const choices = {
      quality: 72,
      targetSsimulacra2: 80,
      chroma: '420' as const,
      progressive: 'search' as const,
      effort: 'fast' as const,
      color: 'convertToSrgb' as const,
    };
    const out = applyCompare(base, choices);
    expect(pickCompare(out)).toEqual(choices);
    expect(out.measure).toBe('full');
    expect(out.metadata).toEqual(base.metadata);
    expect(out.adaptiveQuantization).toBe(base.adaptiveQuantization);
    // Nothing else sneaks in.
    expect(Object.keys(out).sort()).toEqual(Object.keys(base).sort());
    expect(applyCompare(base, { ...choices, extra: 1 } as typeof choices)).not.toHaveProperty('extra');
  });
});
