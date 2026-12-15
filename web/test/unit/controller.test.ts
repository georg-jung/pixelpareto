import { describe, expect, it } from 'vitest';
import { BatchController, type PlanOptions, reportWarnings } from '../../src/batch/controller';
import { FallbackAdapter } from '../../src/fs/fallback';
import { FsaAdapter } from '../../src/fs/fsa';
import { defaultSettings, type Settings } from '../../src/settings/model';
import { FakeWorkerFarm, fakeReport, flush } from '../support/fake-worker';
import { MemDir } from '../support/memfs';

type Lock = { held: boolean; acquire: () => Promise<(() => void) | null> };

function lock(): Lock {
  const l: Lock = {
    held: false,
    acquire: async () => {
      if (l.held) return null;
      l.held = true;
      return () => {
        l.held = false;
      };
    },
  };
  return l;
}

function setup(files: Record<string, string>, size = 2, opts: { noMove?: boolean; lock?: Lock } = {}) {
  const root = new MemDir('Shoot', { noMove: opts.noMove });
  for (const [p, c] of Object.entries(files)) root.put(p, c);
  const farm = new FakeWorkerFarm();
  let t = 0;
  const l = opts.lock ?? lock();
  const ctrl = new BatchController({
    createWorker: farm.create,
    poolSize: () => size,
    now: () => (t += 10),
    acquireLock: l.acquire,
  });
  return { root, farm, ctrl, adapter: new FsaAdapter(root, { token: 'tk' }), lock: l };
}

const skip: PlanOptions = { existingPolicy: 'skip', recursive: false };
const keepBoth: PlanOptions = { existingPolicy: 'keepBoth', recursive: false };

async function run(ctrl: BatchController, settings: Settings = defaultSettings(), prefs = skip) {
  expect(ctrl.start(settings, prefs)).toBe(true);
  await flush();
}

async function finishAll(farm: FakeWorkerFarm) {
  for (let i = 0; i < 100; i++) {
    await flush();
    if (!farm.pending.length) break;
    farm.finish();
  }
  await flush();
}

describe('BatchController: plan and run', () => {
  it('plans, converts and writes, with stats taken from the reports', async () => {
    const {
      root,
      farm,
      ctrl,
      adapter,
      lock: l,
    } = setup({
      'a.tif': 'aaaa',
      'b.tif': 'bbbbbb',
      'c.tif': 'cc',
      'c.jpg': 'existing',
      'note.txt': 'x',
    });
    await ctrl.open(adapter, skip);
    expect(ctrl.phase).toBe('ready');
    expect(ctrl.summary).toMatchObject({ toConvert: 2, alreadyConverted: 1, ignored: 2, totalInputBytes: 10 });
    expect(ctrl.items.map((i) => [i.input, i.output, i.status])).toEqual([
      ['a.tif', 'a.jpg', 'queued'],
      ['b.tif', 'b.jpg', 'queued'],
      ['c.tif', 'c.jpg', 'skipped'],
    ]);
    await run(ctrl);
    expect(l.held).toBe(true);
    expect(ctrl.items.filter((i) => i.status === 'converting')).toHaveLength(2);
    farm.pending[0]?.progress?.(2, 0.5);
    expect(ctrl.items[0]?.stage).toBe(2);
    await finishAll(farm);
    expect(ctrl.phase).toBe('finished');
    expect(l.held).toBe(false);
    expect(root.list()).toEqual(['a.jpg', 'a.tif', 'b.jpg', 'b.tif', 'c.jpg', 'c.tif', 'note.txt']);
    expect(root.read('a.jpg')).toBe('jpeg of a.tif');
    const st = ctrl.stats();
    expect(st).toMatchObject({ total: 3, done: 2, failed: 0, skipped: 1, remaining: 0, inputBytesDone: 200 });
    expect(st.progress).toBe(1);
  });

  it('treats an empty existing JPEG as a leftover to replace, never a non-empty one', async () => {
    const { root, farm, ctrl, adapter } = setup({ 'a.tif': 'a', 'a.jpg': '', 'b.tif': 'b', 'b.jpg': 'real' });
    await ctrl.open(adapter, skip);
    expect(ctrl.summary).toMatchObject({ toConvert: 1, emptyLeftovers: 1, alreadyConverted: 1, replacing: 0 });
    expect(ctrl.items[0]).toMatchObject({ action: 'replace', emptyLeftover: true, status: 'queued' });
    await run(ctrl);
    await finishAll(farm);
    expect(root.read('a.jpg')).toBe('jpeg of a.tif');
    expect(root.read('b.jpg')).toBe('real');
  });

  it('a directory named like the output is never targeted', async () => {
    const { root, farm, ctrl, adapter } = setup({ 'print.tif': 'p' });
    root.mkdir('print.jpg');
    await ctrl.open(adapter, skip);
    expect(ctrl.items[0]?.output).toBe('print (2).jpg');
    await run(ctrl);
    await finishAll(farm);
    expect(root.list()).toContain('print (2).jpg');
  });

  it('failed conversions are reported and can be retried with the run settings', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'bad.tif': 'b' }, 1);
    await ctrl.open(adapter, skip);
    await run(ctrl, { ...defaultSettings(), quality: 77 });
    farm.finish();
    await flush();
    farm.finish({ ok: false, code: 'malformed', message: 'damaged' });
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.items[1]).toMatchObject({ status: 'failed', error: { code: 'malformed', message: 'damaged' } });
    ctrl.retryFailed();
    await flush();
    expect(ctrl.phase).toBe('running');
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.items[1]).toMatchObject({ status: 'done', attempts: 2 });
    expect(root.list()).toContain('bad.jpg');
    expect((farm.settingsSeen.at(-1) as Settings).quality).toBe(77);
  });

  it.each(['permission', 'lock'])('restores failures when retry is blocked by %s', async (blocker) => {
    const { farm, ctrl, adapter, root, lock } = setup({ 'a.tif': 'a', 'b.tif': 'b' });
    await ctrl.open(adapter, skip);
    await run(ctrl);
    for (const fraction of [0.25, 0.75]) {
      farm.pending[0]?.progress?.(2, fraction);
      farm.finish({ ok: false, code: 'malformed', message: `failed at ${fraction}` });
    }
    await flush();
    const original = ctrl.items.map(({ error, fraction }) => ({ status: 'failed', error, fraction }));
    if (blocker === 'permission') root.faults.permission = 'denied';
    else lock.held = true;
    ctrl.retryFailed();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.notice).toMatch(blocker === 'permission' ? /permission/ : /Another PixelPareto tab/);
    expect(ctrl.items).toMatchObject(original);
    expect(ctrl.stats()).toMatchObject({ failed: 2, remaining: 0 });

    root.faults.permission = 'granted';
    lock.held = false;
    ctrl.retryFailed();
    await finishAll(farm);
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.stats().done).toBe(2);
    expect(farm.settingsSeen).toHaveLength(4);
  });

  it('shows the missed target warning exactly once as reported by the core', () => {
    const report = fakeReport(80);
    report.target = { target: 99, reached: false, chosenQuality: 100, attempts: [] };
    report.metrics = { ssimulacra2: 96, psnr: 45 };
    const warning = 'Target SSIMULACRA2 99 not reached; best attempt scores 96 (quality 100).';
    report.warnings = [warning];
    expect(reportWarnings(report)).toEqual([warning]);
    expect(reportWarnings(null)).toEqual([]);
  });

  it('pause stops dispatching; resume continues', async () => {
    const { farm, ctrl, adapter } = setup({ 'a.tif': 'a', 'b.tif': 'b', 'c.tif': 'c' }, 1);
    await ctrl.open(adapter, skip);
    await run(ctrl);
    ctrl.pause();
    expect(ctrl.phase).toBe('paused');
    farm.finish();
    await flush();
    expect(ctrl.items.map((i) => i.status)).toEqual(['done', 'queued', 'queued']);
    await ctrl.resume();
    await finishAll(farm);
    expect(ctrl.phase).toBe('finished');
  });
});

describe('BatchController: cancel and continue', () => {
  it('cancel terminates workers, requeues unfinished files, removes only own partials', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b', 'c.tif': 'c' }, 2);
    root.put('.x.jpg.other-1.pixelpareto-partial', 'another run', Date.now());
    await ctrl.open(adapter, skip);
    await run(ctrl);
    await ctrl.cancel();
    expect(ctrl.phase).toBe('cancelled');
    expect(farm.terminated).toBe(2);
    expect(ctrl.items.map((i) => i.status)).toEqual(['queued', 'queued', 'queued']);
    expect(root.list()).toEqual(['.x.jpg.other-1.pixelpareto-partial', 'a.tif', 'b.tif', 'c.tif']);
  });

  it('a publication in flight when Cancel arrives is recorded as done', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    let cancel: Promise<void> | null = null;
    root.faults.before = (s, name) => {
      if (s === 'move' && name === 'a.jpg' && !cancel) cancel = ctrl.cancel();
    };
    await ctrl.open(adapter, skip);
    await run(ctrl);
    farm.finish();
    await flush();
    await cancel;
    expect(ctrl.phase).toBe('cancelled');
    expect(ctrl.items[0]?.status).toBe('done');
    expect(ctrl.items[1]?.status).toBe('queued');
    expect(ctrl.stats().done).toBe(1);
    expect(root.list()).toEqual(['a.jpg', 'a.tif', 'b.tif']);
  });

  it('Continue resumes the cancelled run without a rescan: no duplicates under Keep both, same settings', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b', 'c.tif': 'c' }, 1);
    await ctrl.open(adapter, keepBoth);
    await run(ctrl, { ...defaultSettings(), quality: 66 }, keepBoth);
    farm.finish(); // a.jpg written
    await flush();
    await ctrl.cancel();
    root.put('d.tif', 'new file added meanwhile');
    ctrl.continueRun();
    await flush();
    expect(ctrl.phase).toBe('running');
    await finishAll(farm);
    expect(ctrl.phase).toBe('finished');
    expect(root.list()).toEqual(['a.jpg', 'a.tif', 'b.jpg', 'b.tif', 'c.jpg', 'c.tif', 'd.tif']);
    expect(farm.settingsSeen.every((s) => (s as Settings).quality === 66)).toBe(true);
    expect(ctrl.items).toHaveLength(3);
  });

  it('a later explicit scan includes new inputs and skips finished ones', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a' }, 1);
    await ctrl.open(adapter, skip);
    await run(ctrl);
    root.put('late.tif', 'added during the run');
    await finishAll(farm);
    expect(ctrl.items.map((i) => i.input)).toEqual(['a.tif']);
    await ctrl.rescan(skip);
    expect(ctrl.summary).toMatchObject({ toConvert: 1, alreadyConverted: 1 });
    expect(ctrl.phase).toBe('ready'); // no auto-start
  });
});

describe('BatchController: authority of operations', () => {
  it('refuses to start a plan made with other options', async () => {
    const { ctrl, adapter } = setup({ 'a.tif': 'a', 'a.jpg': 'x' });
    await ctrl.open(adapter, skip);
    expect(ctrl.start(defaultSettings(), { existingPolicy: 'replace', recursive: false })).toBe(false);
    expect(ctrl.phase).toBe('ready');
  });

  it('opening another folder drops the previous plan at once', async () => {
    const { ctrl, adapter } = setup({ 'a.tif': 'a' });
    await ctrl.open(adapter, skip);
    expect(ctrl.items).toHaveLength(1);
    const other = setup({ 'b.tif': 'b', 'c.tif': 'c' });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    other.root.faults.before = async (s) => {
      if (s === 'values') await gate;
    };
    const pending = ctrl.open(other.adapter, skip);
    await flush();
    expect(ctrl.phase).toBe('scanning');
    expect(ctrl.items).toHaveLength(0);
    expect(ctrl.summary).toBeNull();
    release();
    await pending;
    expect(ctrl.items.map((i) => i.input)).toEqual(['b.tif', 'c.tif']);
  });

  it('a rescan keeps the previous plan until the new one replaces it', async () => {
    const { ctrl, adapter, root } = setup({ 'a.tif': 'a', 'a.jpg': 'x' });
    await ctrl.open(adapter, skip);
    const before = ctrl.summary;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    root.faults.before = async (s) => {
      if (s === 'values') await gate;
    };
    const pending = ctrl.rescan({ existingPolicy: 'replace', recursive: false });
    await flush();
    expect(ctrl.phase).toBe('scanning');
    expect(ctrl.summary).toBe(before);
    expect(ctrl.items).toHaveLength(1);
    expect(ctrl.planOptions).toBeNull();
    release();
    await pending;
    expect(ctrl.phase).toBe('ready');
    expect(ctrl.items[0]?.action).toBe('replace');
  });

  it('a rescan after a finished run drops the old plan at once', async () => {
    const { ctrl, adapter, root, farm } = setup({ 'a.tif': 'a' });
    await ctrl.open(adapter, skip);
    await run(ctrl);
    await finishAll(farm);
    expect(ctrl.phase).toBe('finished');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    root.faults.before = async (s) => {
      if (s === 'values') await gate;
    };
    const pending = ctrl.rescan(skip);
    await flush();
    expect(ctrl.phase).toBe('scanning');
    expect(ctrl.items).toHaveLength(0);
    expect(ctrl.summary).toBeNull();
    release();
    await pending;
    expect(ctrl.phase).toBe('ready');
    expect(ctrl.summary).toMatchObject({ toConvert: 0, alreadyConverted: 1 });
  });

  it('a superseded scan never becomes the plan', async () => {
    const { ctrl, adapter, root } = setup({ 'a.tif': 'a', 'a.jpg': 'x' });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    root.faults.before = async (s) => {
      if (s === 'values' && first) {
        first = false;
        await gate;
      }
    };
    ctrl.adapter = adapter;
    const slow = ctrl.rescan({ existingPolicy: 'replace', recursive: false });
    await flush();
    await ctrl.rescan(skip);
    release();
    await slow;
    expect(ctrl.planOptions).toEqual(skip);
    expect(ctrl.items[0]?.action).toBe('skip');
  });

  it('a second Start and a folder switch during starting have no effect on the old run', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a' }, 1);
    let grant: (v: PermissionState) => void = () => undefined;
    root.requestPermission = () =>
      new Promise<PermissionState>((r) => {
        grant = r;
      });
    root.queryPermission = async () => 'prompt';
    await ctrl.open(adapter, skip);
    expect(ctrl.start(defaultSettings(), skip)).toBe(true);
    expect(ctrl.phase).toBe('starting');
    expect(ctrl.start(defaultSettings(), skip)).toBe(false);
    expect(ctrl.isBusy).toBe(true);
    await expect(ctrl.open(new FsaAdapter(new MemDir('Other')), skip)).rejects.toThrow();
    ctrl.close();
    expect(ctrl.adapter).toBe(adapter);
    await flush();
    grant('granted');
    await flush();
    expect(ctrl.phase).toBe('running');
    await finishAll(farm);
    expect(farm.settingsSeen).toHaveLength(1);
  });

  it('does not start while another tab holds the batch lock', async () => {
    const l = lock();
    l.held = true;
    const { farm, ctrl, adapter } = setup({ 'a.tif': 'a' }, 1, { lock: l });
    await ctrl.open(adapter, skip);
    await run(ctrl);
    expect(ctrl.phase).toBe('ready');
    expect(ctrl.notice).toMatch(/Another PixelPareto tab/);
    expect(farm.created).toBe(0);
  });

  it('removes stale partials at start but keeps fresh ones of other writers', async () => {
    const { ctrl, adapter, root } = setup({ 'a.tif': 'a' }, 1);
    root.put('.old.jpg.x-1.pixelpareto-partial', 'p', Date.now() - 60 * 60 * 1000);
    root.put('.new.jpg.y-1.pixelpareto-partial', 'p', Date.now());
    // Old, but not a name our writers create: never deleted.
    root.put('.notes.pixelpareto-partial', 'p', Date.now() - 60 * 60 * 1000);
    await ctrl.open(adapter, skip);
    await run(ctrl);
    expect(root.list().filter((n) => n.includes('partial'))).toEqual([
      '.new.jpg.y-1.pixelpareto-partial',
      '.notes.pixelpareto-partial',
    ]);
  });
});

describe('BatchController: file system and worker failures', () => {
  it('a revoked permission pauses the batch and requeues the file', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    await ctrl.open(adapter, skip);
    await run(ctrl);
    root.faults.permission = 'denied';
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('paused');
    expect(ctrl.pauseReason).toBe('permission');
    expect(ctrl.items[0]?.status).toBe('queued');
    root.faults.permission = 'granted';
    await ctrl.resume();
    await finishAll(farm);
    expect(ctrl.phase).toBe('finished');
    expect(root.list()).toEqual(['a.jpg', 'a.tif', 'b.jpg', 'b.tif']);
  });

  it('a full disk pauses with its own reason; other write errors fail the file', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    await ctrl.open(adapter, skip);
    await run(ctrl);
    root.faults.fail = { write: 'QuotaExceededError' };
    farm.finish();
    await flush();
    expect(ctrl.pauseReason).toBe('disk-full');
    root.faults.fail = { write: 'InvalidStateError' };
    await ctrl.resume();
    await flush();
    farm.finish();
    await flush();
    expect(ctrl.items[0]).toMatchObject({ status: 'failed', error: { code: 'write-failed' } });
    root.faults.fail = {};
    farm.finish();
    await flush();
    expect(ctrl.phase).toBe('finished');
    expect(root.list()).toEqual(['a.tif', 'b.jpg', 'b.tif']);
  });

  it('inputs that vanish fail; outputs that appear are skipped', async () => {
    const { farm, ctrl, adapter, root } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    await ctrl.open(adapter, skip);
    root.entries.delete('a.tif');
    root.put('b.jpg', 'someone else');
    await run(ctrl);
    expect(ctrl.items[0]).toMatchObject({ status: 'failed', error: { code: 'not-found' } });
    expect(ctrl.items[1]).toMatchObject({ status: 'skipped' });
    expect(farm.settingsSeen).toEqual([]); // nothing was converted
    expect(root.read('b.jpg')).toBe('someone else');
    expect(ctrl.phase).toBe('finished');
  });

  it('a worker that cannot be created fails its files instead of stranding them', async () => {
    const { farm, ctrl, adapter } = setup({ 'a.tif': 'a', 'b.tif': 'b' }, 1);
    farm.throwOnCreate = true;
    await ctrl.open(adapter, skip);
    await run(ctrl);
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.items.map((i) => i.error?.code)).toEqual(['worker-failed', 'worker-failed']);
  });

  it('a rejected convert() with a live signal is a failure, not a cancellation', async () => {
    const { farm, ctrl, adapter } = setup({ 'a.tif': 'a' }, 1);
    farm.rejectWith = new Error('DataCloneError');
    await ctrl.open(adapter, skip);
    await run(ctrl);
    expect(ctrl.phase).toBe('finished');
    expect(ctrl.items[0]).toMatchObject({ status: 'failed', error: { code: 'worker-failed' } });
  });
});

describe('BatchController: download mode', () => {
  it('suggests unique names across subfolders', async () => {
    const farm = new FakeWorkerFarm();
    farm.auto = () => ({ ok: true, jpeg: new ArrayBuffer(3), report: null as never });
    const names: string[] = [];
    const file = (n: string) => new File(['x'], n);
    const adapter = new FallbackAdapter(
      'Export',
      [
        { segments: ['print.tif'], file: file('print.tif') },
        { segments: ['day1', 'print.tif'], file: file('print.tif') },
        { segments: ['day2', 'print.tif'], file: file('print.tif') },
        { segments: ['day2', 'solo.tif'], file: file('solo.tif') },
      ],
      (name) => {
        names.push(name);
      },
    );
    const ctrl = new BatchController({
      createWorker: farm.create,
      poolSize: () => 1,
      acquireLock: async () => () => undefined,
    });
    await ctrl.open(adapter, { existingPolicy: 'skip', recursive: true });
    expect(ctrl.start(defaultSettings(), { existingPolicy: 'skip', recursive: true })).toBe(true);
    await flush(40);
    expect(names.sort()).toEqual(['day1_print.jpg', 'day2_print.jpg', 'print.jpg', 'solo.jpg']);
  });
});
