import { expect, it } from 'vitest';
import { hasRelaxedSimd } from '../../src/capabilities';

it('detects relaxed SIMD in V8 (the probe is a valid relaxed-SIMD module)', () => {
  expect(hasRelaxedSimd()).toBe(true);
});
