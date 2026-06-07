import { describe, expect, it } from 'vitest';

import { clampPercent, formatCountdown, tierBadge } from './format';

describe('formatCountdown', () => {
  const NOW = Date.parse('2026-06-05T10:00:00.000Z');

  it('returns hours and minutes for a future reset', () => {
    const resetAt = '2026-06-05T12:14:00.000Z';
    expect(formatCountdown(resetAt, NOW)).toBe('2h 14m');
  });

  it('returns days and hours for a reset more than 24h away', () => {
    const resetAt = '2026-06-08T14:00:00.000Z';
    expect(formatCountdown(resetAt, NOW)).toBe('3d 4h');
  });

  it('returns "<1m" when the reset is less than 60s away', () => {
    const resetAt = '2026-06-05T10:00:30.000Z';
    expect(formatCountdown(resetAt, NOW)).toBe('<1m');
  });

  it('returns "—" when resetAt is null', () => {
    expect(formatCountdown(null, NOW)).toBe('—');
  });

  it('returns "—" when resetAt is undefined', () => {
    expect(formatCountdown(undefined, NOW)).toBe('—');
  });

  it('returns "—" when resetAt is in the past', () => {
    const resetAt = '2026-06-05T09:00:00.000Z';
    expect(formatCountdown(resetAt, NOW)).toBe('—');
  });

  it('accepts a Date object', () => {
    const resetAt = new Date('2026-06-05T12:14:00.000Z');
    expect(formatCountdown(resetAt, NOW)).toBe('2h 14m');
  });
});

describe('clampPercent', () => {
  it('clamps negative values to 0', () => {
    expect(clampPercent(-5)).toBe(0);
  });

  it('clamps values above 100 to 100', () => {
    expect(clampPercent(150)).toBe(100);
  });

  it('passes through values in range', () => {
    expect(clampPercent(42)).toBe(42);
  });

  it('passes through boundary values', () => {
    expect(clampPercent(0)).toBe(0);
    expect(clampPercent(100)).toBe(100);
  });
});

describe('tierBadge', () => {
  it('returns Official for official tier', () => {
    expect(tierBadge('official')).toEqual({ label: 'Official', variant: 'official' });
  });

  it('returns Best-effort for undocumented tier', () => {
    expect(tierBadge('undocumented')).toEqual({ label: 'Best-effort', variant: 'best-effort' });
  });

  it('returns Best-effort (unofficial) for disallowed tier', () => {
    expect(tierBadge('disallowed')).toEqual({ label: 'Best-effort (unofficial)', variant: 'unofficial' });
  });
});
