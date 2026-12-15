/** Controllable fake conversion workers for pool and controller tests. */

import type { ConvertJob, ConvertOutcome, ConvertWorker, ProgressFn } from '../../src/worker/client';
import { WorkerTerminated } from '../../src/worker/client';
import type { ConversionReport, WasmInfo } from '../../src/worker/protocol';

export interface Pending {
  job: ConvertJob;
  worker: FakeWorker;
  progress?: ProgressFn;
  resolve(o: ConvertOutcome): void;
}

export class FakeWorkerFarm {
  created = 0;
  terminated = 0;
  active = 0;
  maxActive = 0;
  pending: Pending[] = [];
  /** When set, jobs complete immediately with this function's result. */
  auto: ((job: ConvertJob) => ConvertOutcome) | null = null;
  /** The worker factory throws (e.g. Worker constructor blocked). */
  throwOnCreate = false;
  /** convert() rejects with this error (transport failure). */
  rejectWith: Error | null = null;
  /** Settings of every job, for assertions. */
  settingsSeen: unknown[] = [];
  /** WASM memory a worker reports after a job (its high-water mark); unset: unknown. */
  memoryFor: ((job: ConvertJob, worker: FakeWorker) => number) | null = null;
  /** Names of the jobs running together, recorded whenever one starts. */
  concurrent: string[][] = [];

  create = (): FakeWorker => {
    if (this.throwOnCreate) throw new Error('Worker construction failed');
    this.created += 1;
    return new FakeWorker(this);
  };

  /** Complete the oldest pending job. */
  finish(outcome?: Partial<ConvertOutcome> & { ok?: boolean }, index = 0): Pending {
    const p = this.pending.splice(index, 1)[0];
    if (!p) throw new Error('no pending job');
    this.active -= 1;
    if (this.memoryFor) p.worker.memoryBytes = this.memoryFor(p.job, p.worker);
    p.resolve(outcome && outcome.ok === false ? (outcome as ConvertOutcome) : okOutcome(p.job));
    return p;
  }
}

export function fakeReport(bytes: number): ConversionReport {
  return {
    input: {
      format: 'TIFF',
      compression: 'None',
      bitsPerSample: 16,
      colorModel: 'RGB',
      alphaFlattened: false,
      warnings: [],
      width: 2000,
      height: 1000,
      orientation: 1,
      bytes: 100,
    },
    output: {
      width: 2000,
      height: 1000,
      bytes,
      encode: { quality: 90, chroma: '444', progressive: 'standard', effort: 'balanced', adaptiveQuantization: true },
      trellis: 'rdo',
      adaptiveQuantizationApplied: true,
    },
    color: { source: 'sRGB', output: 'sRGB', convertedToSrgb: false, embeddedProfile: null, warnings: [] },
    metadata: {
      captureTime: null,
      camera: null,
      lens: null,
      written: [],
      removed: [],
      warnings: [],
      sourceHadLocation: false,
      locationWritten: false,
    },
    metrics: null,
    timingsMs: { decode: 1, color: 1, encode: 1, metadata: 1, measure: 0 },
    warnings: [],
  };
}

export function okOutcome(job: ConvertJob): ConvertOutcome {
  const jpeg = new TextEncoder().encode(`jpeg of ${job.name}`).buffer as ArrayBuffer;
  return { ok: true, jpeg, report: fakeReport(jpeg.byteLength) };
}

export class FakeWorker implements ConvertWorker {
  readonly ready: Promise<WasmInfo> = Promise.resolve({ version: 'fake', encoder: 'fake', simd128: true });
  dead = false;
  memoryBytes: number | undefined;
  private current: Pending | null = null;

  constructor(private readonly farm: FakeWorkerFarm) {}

  convert(job: ConvertJob, progress?: ProgressFn): Promise<ConvertOutcome> {
    if (this.dead) return Promise.reject(new WorkerTerminated());
    this.farm.settingsSeen.push(job.settings);
    if (this.farm.rejectWith) return Promise.reject(this.farm.rejectWith);
    if (this.farm.auto) return Promise.resolve(this.farm.auto(job));
    return new Promise((resolve, reject) => {
      this.farm.active += 1;
      this.farm.maxActive = Math.max(this.farm.maxActive, this.farm.active);
      const p: Pending = { job, worker: this, progress, resolve };
      this.current = p;
      this.farm.pending.push(p);
      this.farm.concurrent.push(this.farm.pending.map((q) => q.job.name));
      this.rejectCurrent = (e) => {
        const i = this.farm.pending.indexOf(p);
        if (i >= 0) {
          this.farm.pending.splice(i, 1);
          this.farm.active -= 1;
        }
        reject(e);
      };
    });
  }

  private rejectCurrent: ((e: unknown) => void) | null = null;

  terminate(): void {
    if (this.dead) return;
    this.dead = true;
    this.farm.terminated += 1;
    if (this.current) this.rejectCurrent?.(new WorkerTerminated());
  }
}

/** Let promises settle. */
export async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}
