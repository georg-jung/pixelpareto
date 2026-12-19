import { expect, it } from 'vitest';
import { duration } from '../../src/ui/format';

it('durations: under a second is "<1s", not "0s"', () => {
  expect(duration(0.2)).toBe('<1s');
  expect(duration(0)).toBe('0s');
  expect(duration(1.4)).toBe('1s');
  expect(duration(83)).toBe('1m 23s');
  expect(duration(null)).toBe('—');
});
