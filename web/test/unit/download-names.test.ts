import { describe, expect, it } from 'vitest';
import { assignDownloadNames, type BatchItem } from '../../src/batch/controller';

function item(dir: string[], output: string): BatchItem {
  return { dir, output, downloadName: output } as unknown as BatchItem;
}

describe('assignDownloadNames', () => {
  it('prefixes duplicates from subfolders and keeps unique names', () => {
    const items = [item([], 'print.jpg'), item(['day1'], 'print.jpg'), item(['day2'], 'other.jpg')];
    assignDownloadNames(items);
    expect(items.map((i) => i.downloadName)).toEqual(['print.jpg', 'day1_print.jpg', 'other.jpg']);
  });

  it('numbers prefixed names that collide with other outputs', () => {
    const items = [
      item([], 'print.jpg'),
      item([], 'day1_print.jpg'),
      item(['day1'], 'print.jpg'),
      item(['a_b'], 'x.jpg'),
      item(['a', 'b'], 'x.jpg'),
    ];
    assignDownloadNames(items);
    const names = items.map((i) => i.downloadName);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    expect(names).toEqual(['print.jpg', 'day1_print.jpg', 'day1_print (2).jpg', 'a_b_x.jpg', 'a_b_x (2).jpg']);
  });
});
