/** `isLap`: the one place that says which intervals of a seat are laps. */
import { describe, expect, it } from 'vitest';
import { isLap } from '../src/lib/laps.js';

describe('isLap', () => {
  const plain = { restart: false, timer_restarted: false, gap: false };

  it('is true for an interval that is none of the three', () => {
    expect(isLap(plain)).toBe(true);
  });

  it('is false for a restart, a timer restart and a gap', () => {
    expect(isLap({ ...plain, restart: true })).toBe(false);
    expect(isLap({ ...plain, timer_restarted: true })).toBe(false);
    expect(isLap({ ...plain, gap: true })).toBe(false);
  });
});
