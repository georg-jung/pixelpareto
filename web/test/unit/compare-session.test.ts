import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings, type Settings } from '../../src/settings/model';
import { applyCompare, CompareSession, ENCODE_DEBOUNCE_MS, pickCompare } from '../../src/ui/compare-session';
import type { CompareBackend, Encoded, Outcome, Rendered } from '../../src/worker/compare-client';
import type { ConversionReport, Metrics, PreviewInfo } from '../../src/worker/protocol';

type Kind = 'open' | 'encode' | 'measure' | 'keep' | 'render';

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
  measure(jpeg: ArrayBuffer) {
    return this.call<Metrics>('measure', jpeg);
  }
  keep() {
    return this.call<null>('keep', null);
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
    warnings: [],
  } as unknown as ConversionReport;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('comparison session', () => {
  let backends: FakeBackend[];
  let session: CompareSession;
  /** The newest worker; right after an encode that is the measuring one. */
  const latest = () => backends[backends.length - 1] as FakeBackend;
  /** The view worker (the first one, until a test replaces it). */
  let view: FakeBackend;
  const settings = (q: number, patch: Partial<Settings> = {}): Settings => ({
    ...defaultSettings(),
    quality: q,
    ...patch,
  });
  const encoded = (q: number, metrics: Metrics | null = null) => ({
    ok: true as const,
    value: { report: report(q, metrics), jpeg: new ArrayBuffer(4) },
  });
  const later = async (ms = ENCODE_DEBOUNCE_MS) => {
    vi.advanceTimersByTime(ms);
    await flush();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    backends = [];
    session = new CompareSession({
      backend: () => {
        const b = new FakeBackend();
        backends.push(b);
        return b;
      },
      settings: settings(90),
      onChange: () => undefined,
    });
    view = backends[0] as FakeBackend;
  });
  afterEach(() => vi.useRealTimers());

  /** The measuring worker opens the photo and measures. */
  async function measured(m: Metrics = { psnr: 40, ssimulacra2: 85 }): Promise<void> {
    const w = latest();
    w.take('open').resolve({ ok: true, value: info });
    await flush();
    w.take('measure').resolve({ ok: true, value: m });
    await flush();
  }

  async function openAndFinish(q = 90): Promise<void> {
    void session.open(new Blob(['x']));
    await flush();
    view.take('open').resolve({ ok: true, value: info });
    await flush();
    view.take('encode').resolve(encoded(q));
    await flush();
    await measured();
  }

  it('measures in a second worker, so the view worker stays free to render', async () => {
    void session.open(new Blob(['x']));
    await flush();
    expect(session.state.phase).toBe('opening');
    const open = view.take('open');
    expect(open.arg).toBe('preserve');
    open.resolve({ ok: true, value: info });
    await flush();
    expect(session.state.phase).toBe('encoding');
    expect(session.state.sourceGeneration).toBe(1);
    const jpeg = new ArrayBuffer(4);
    view.take('encode').resolve({ ok: true, value: { report: report(90), jpeg } });
    await flush();
    // Size and pixels first.
    expect(session.state.phase).toBe('measuring');
    expect(session.state.report?.output.bytes).toBe(1090);
    expect(session.state.report?.metrics).toBeNull();
    // The measurement goes to its own worker, which gets the JPEG.
    const measurer = latest();
    expect(measurer).not.toBe(view);
    const mopen = measurer.take('open');
    expect(mopen.arg).toBe('preserve');
    mopen.resolve({ ok: true, value: info });
    await flush();
    expect(measurer.take('measure').arg).toBe(jpeg);
    expect(view.pending('measure')).toBe(0);
    // Rendering is not stuck behind it.
    void session.render('ov-jpeg', { layer: 'jpeg', x: 0, y: 0, w: 40, h: 30, outW: 40, outH: 30, gain: 1 });
    expect(view.pending('render')).toBe(1);
    expect(measurer.pending('render')).toBe(0);
  });

  it('shows the metrics when the measuring worker finishes, then frees it', async () => {
    await openAndFinish();
    expect(session.state.phase).toBe('ready');
    expect(session.state.report?.metrics?.ssimulacra2).toBe(85);
    expect(session.state.encodedSettings?.quality).toBe(90);
    expect(latest().terminated).toBe(true);
    expect(view.terminated).toBe(false);
  });

  it('debounces changes into one encode with the latest settings', async () => {
    await openAndFinish();
    session.update(settings(80));
    session.update(settings(70));
    await later(ENCODE_DEBOUNCE_MS - 1);
    session.update(settings(60));
    expect(session.state.phase).toBe('encoding');
    await later(ENCODE_DEBOUNCE_MS - 1);
    expect(view.pending('encode')).toBe(0);
    await later(1);
    expect(view.pending('encode')).toBe(1);
    expect((view.take('encode').arg as Settings).quality).toBe(60);
  });

  it('shows but does not measure an encode for older settings, and lets a plain encode finish', async () => {
    await openAndFinish();
    session.update(settings(80));
    await later();
    const old = view.take('encode');
    session.update(settings(70));
    await later();
    const count = backends.length;
    const gen = session.state.jpegGeneration;
    old.resolve(encoded(80));
    await flush();
    // The worker's pixels are now Q80: report and generation follow them.
    expect(session.state.report?.output.encode.quality).toBe(80);
    expect(session.state.encodedSettings?.quality).toBe(80);
    expect(session.state.jpegGeneration).toBe(gen + 1);
    expect(session.state.phase).toBe('encoding');
    expect(backends).toHaveLength(count); // no measuring worker for it
    expect(view.terminated).toBe(false);
    view.take('encode').resolve(encoded(70));
    await flush();
    expect(session.state.phase).toBe('measuring');
    expect(session.state.encodedSettings?.quality).toBe(70);
  });

  it('abandons a running measurement by terminating only its worker', async () => {
    await openAndFinish();
    session.update(settings(80));
    await later();
    view.take('encode').resolve(encoded(80));
    await flush();
    expect(session.state.phase).toBe('measuring');
    const measurer = latest();
    measurer.take('open').resolve({ ok: true, value: info });
    await flush();
    expect(measurer.pending('measure')).toBe(1);
    session.update(settings(70));
    expect(measurer.terminated).toBe(true);
    await later();
    // The view worker keeps its photo: no reopen, the encode goes straight to it.
    expect(view.terminated).toBe(false);
    expect(view.pending('open')).toBe(0);
    expect(session.state.jpegReady).toBe(true);
    expect((view.take('encode').arg as Settings).quality).toBe(70);
  });

  it('abandons a running target search by replacing the view worker', async () => {
    await openAndFinish();
    session.update(settings(80, { targetSsimulacra2: 80 }));
    await later();
    expect(view.pending('encode')).toBe(1);
    const count = backends.length;
    session.update(settings(80, { targetSsimulacra2: 85 }));
    await later();
    expect(view.terminated).toBe(true);
    expect(backends).toHaveLength(count + 1);
    view = latest();
    // The JPEG layers wait for the new worker's encode.
    expect(session.state.jpegReady).toBe(false);
    view.take('open').resolve({ ok: true, value: info });
    await flush();
    // Target mode reports metrics from its search: no separate measurement.
    view.take('encode').resolve(encoded(77, { psnr: 41, ssimulacra2: 85.2 }));
    await flush();
    expect(session.state.phase).toBe('ready');
    expect(session.state.jpegReady).toBe(true);
    expect(backends).toHaveLength(count + 1);
  });

  it('an older request finishing does not hide a newer target search from the restart rule', async () => {
    await openAndFinish();
    session.update(settings(80));
    await later();
    const plain = view.take('encode');
    session.update(settings(80, { targetSsimulacra2: 80 }));
    await later();
    plain.resolve(encoded(80));
    await flush();
    // The target search is queued/running; a change must abandon it.
    session.update(settings(80, { targetSsimulacra2: 85 }));
    await later();
    expect(view.terminated).toBe(true);
  });

  it('replaces a view worker that failed as a whole on the next change', async () => {
    await openAndFinish();
    session.update(settings(80));
    await later();
    view.take('encode').resolve({ ok: false, cancelled: false, code: 'worker-failed', message: 'gone' });
    await flush();
    expect(session.state.phase).toBe('error');
    session.update(settings(70));
    await later();
    expect(view.terminated).toBe(true);
    view = latest();
    view.take('open').resolve({ ok: true, value: info });
    await flush();
    expect((view.take('encode').arg as Settings).quality).toBe(70);
  });

  it('reports encode failures, ignores cancellations, and keeps the JPEG when measuring fails', async () => {
    await openAndFinish();
    session.update(settings(80));
    await later();
    view.take('encode').resolve({ ok: false, cancelled: true, code: 'cancelled', message: '' });
    await flush();
    expect(session.state.phase).toBe('encoding');
    session.update(settings(70));
    await later();
    view.take('encode').resolve({ ok: false, cancelled: false, code: 'crashed', message: 'boom' });
    await flush();
    expect(session.state.phase).toBe('error');
    expect(session.state.error).toEqual({ code: 'crashed', message: 'boom' });
    session.update(settings(60));
    await later();
    view.take('encode').resolve(encoded(60));
    await flush();
    latest().take('open').resolve({ ok: false, cancelled: false, code: 'out-of-memory', message: 'full' });
    await flush();
    // A failed measurement keeps the JPEG and says so.
    expect(session.state.phase).toBe('ready');
    expect(session.state.error).toBeNull();
    expect(session.state.report?.output.encode.quality).toBe(60);
    expect(session.state.report?.warnings.at(-1)).toMatch(/could not be measured: full/);
  });

  it('takes new image info when the color handling changed', async () => {
    await openAndFinish();
    const gen = session.state.sourceGeneration;
    session.update(settings(90, { color: 'convertToSrgb' }));
    await later();
    const converted = { ...info, displayConverted: true };
    view.take('encode').resolve({ ok: true, value: { ...encoded(90).value, info: converted } });
    await flush();
    expect(session.state.info?.displayConverted).toBe(true);
    expect(session.state.sourceGeneration).toBe(gen + 1);
    // The measuring worker prepares the photo with the same color handling.
    expect(latest().take('open').arg).toBe('convertToSrgb');
  });

  it('closing terminates both workers and stops timers', async () => {
    await openAndFinish();
    session.update(settings(50));
    await later();
    view.take('encode').resolve(encoded(50));
    await flush();
    const measurer = latest();
    session.close();
    await later(ENCODE_DEBOUNCE_MS * 2);
    expect(view.terminated).toBe(true);
    expect(measurer.terminated).toBe(true);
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
