import { describe, expect, it } from 'vitest';
import { calculatePoints } from '../../src/game/scoring.js';

describe('calculatePoints', () => {
  const base = { base: 1000, timeLimitSec: 20 };

  it('awards the full base for an instant correct answer', () => {
    expect(calculatePoints({ ...base, isCorrect: true, responseTimeMs: 0 })).toBe(1000);
  });

  it('awards 75% at half time', () => {
    expect(calculatePoints({ ...base, isCorrect: true, responseTimeMs: 10_000 })).toBe(750);
  });

  it('awards 50% at the time limit', () => {
    expect(calculatePoints({ ...base, isCorrect: true, responseTimeMs: 20_000 })).toBe(500);
  });

  it('clamps beyond the limit to half the base', () => {
    expect(calculatePoints({ ...base, isCorrect: true, responseTimeMs: 999_999 })).toBe(500);
  });

  it('clamps negative response times to the full base', () => {
    expect(calculatePoints({ ...base, isCorrect: true, responseTimeMs: -50 })).toBe(1000);
  });

  it('awards zero for an incorrect answer regardless of speed', () => {
    expect(calculatePoints({ ...base, isCorrect: false, responseTimeMs: 0 })).toBe(0);
  });

  it('rounds to whole points and keeps odd bases in range', () => {
    const odd = { base: 999, timeLimitSec: 10 };
    expect(calculatePoints({ ...odd, isCorrect: true, responseTimeMs: 0 })).toBe(999);
    expect(calculatePoints({ ...odd, isCorrect: true, responseTimeMs: 5_000 })).toBe(749);
    expect(calculatePoints({ ...odd, isCorrect: true, responseTimeMs: 10_000 })).toBe(500);
    expect(calculatePoints({ ...odd, isCorrect: true, responseTimeMs: 20_000 })).toBe(500);
  });
});
