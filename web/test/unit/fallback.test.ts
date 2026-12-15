import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserDownload, FallbackAdapter } from '../../src/fs/fallback';

describe('browserDownload', () => {
  const clicks: [string, string, number][] = [];
  const revoked: [string, number][] = [];

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    clicks.length = 0;
    revoked.length = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${clicks.length}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revoked.push([url, Date.now()]);
    });
    vi.stubGlobal('document', {
      body: { append() {} },
      createElement: () => ({
        href: '',
        download: '',
        style: {},
        click() {
          clicks.push([this.download, this.href, Date.now()]);
        },
        remove() {},
      }),
    });
  });

  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('spaces FIFO clicks 250 ms apart and keeps every URL alive for 60 s after its click', async () => {
    const bytes = new ArrayBuffer(4);
    const first = browserDownload('0.jpg', bytes);
    vi.advanceTimersByTime(100);
    const rest = Array.from({ length: 19 }, (_, i) => browserDownload(`${i + 1}.jpg`, bytes));
    vi.advanceTimersByTime(149);
    expect(clicks).toEqual([['0.jpg', 'blob:0', 0]]);
    expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(expect.any(Blob));
    vi.advanceTimersByTime(59_750);
    await Promise.all([first, ...rest]);
    expect(clicks).toEqual(Array.from({ length: 20 }, (_, i) => [`${i}.jpg`, `blob:${i}`, i * 250]));
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(revoked).toEqual([['blob:0', 60_000]]);
    vi.runAllTimers();
    expect(revoked).toEqual(clicks.map(([, url, t]) => [url, t + 60_000]));
  });

  it('drops cancelled writes before creating a URL and continues with the next JPEG', async () => {
    const adapter = new FallbackAdapter('Folder', []);
    const ctrl = new AbortController();
    const bytes = new ArrayBuffer(4);
    await browserDownload('first.jpg', bytes);
    const cancelled = adapter.writeOutput([], 'cancel.jpg', bytes, { replace: false, signal: ctrl.signal });
    const last = adapter.writeOutput([], 'last.jpg', bytes, { replace: false, downloadName: 'day_last.jpg' });
    ctrl.abort();
    vi.advanceTimersByTime(250);
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await last;
    expect(clicks).toEqual([
      ['first.jpg', 'blob:0', 0],
      ['day_last.jpg', 'blob:1', 250],
    ]);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
  });
});
