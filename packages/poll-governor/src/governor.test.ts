import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PollGovernorError,
  createPollGovernor,
  createSeededJitter,
  parseRetryAfter,
  type PollGovernor,
} from './governor';

function createTestGovernor(): PollGovernor<{ value: number }> {
  return createPollGovernor<{ value: number }>({
    bucketCapacity: 2,
    refillTokens: 1,
    refillIntervalMs: 1_000,
    cacheTtlMs: 5_000,
    initialBackoffMs: 1_000,
    maxBackoffMs: 30_000,
    jitterRatio: 0.2,
    rng: createSeededJitter(7),
    now: () => Date.now(),
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('poll governor budget bucket', () => {
  it('exhausts budget on recorded polls and refills deterministically over time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T10:00:00.000Z'));
    const governor = createTestGovernor();

    expect(governor.shouldPoll('acct_a')).toMatchObject({ allowed: true, reason: 'allowed' });

    governor.recordResult('acct_a');
    governor.recordResult('acct_a');

    expect(governor.shouldPoll('acct_a')).toMatchObject({
      allowed: false,
      reason: 'budget-exhausted',
      nextPollAt: new Date('2026-06-05T10:00:01.000Z').toISOString(),
    });

    vi.advanceTimersByTime(999);
    expect(governor.shouldPoll('acct_a').allowed).toBe(false);

    vi.advanceTimersByTime(1);
    expect(governor.shouldPoll('acct_a')).toMatchObject({ allowed: true, reason: 'allowed' });
    expect(governor.getState('acct_a').tokensRemaining).toBe(1);
  });
});

describe('poll governor failure backoff', () => {
  it('grows exponential backoff across three or more failures', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T10:00:00.000Z'));
    const governor = createPollGovernor({
      bucketCapacity: 10,
      refillTokens: 10,
      refillIntervalMs: 1_000,
      cacheTtlMs: 5_000,
      initialBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      jitterRatio: 0,
      now: () => Date.now(),
    });

    governor.recordFailure('acct_a');
    expect(governor.getState('acct_a').failureCount).toBe(1);
    expect(governor.getState('acct_a').backoffUntil).toBe(
      new Date('2026-06-05T10:00:01.000Z').toISOString(),
    );

    vi.advanceTimersByTime(1_000);
    governor.recordFailure('acct_a');
    expect(governor.getState('acct_a').failureCount).toBe(2);
    expect(governor.getState('acct_a').backoffUntil).toBe(
      new Date('2026-06-05T10:00:03.000Z').toISOString(),
    );

    vi.advanceTimersByTime(2_000);
    governor.recordFailure('acct_a');
    expect(governor.getState('acct_a').failureCount).toBe(3);
    expect(governor.getState('acct_a').backoffUntil).toBe(
      new Date('2026-06-05T10:00:07.000Z').toISOString(),
    );

    expect(governor.shouldPoll('acct_a')).toMatchObject({
      allowed: false,
      reason: 'backoff',
      nextPollAt: new Date('2026-06-05T10:00:07.000Z').toISOString(),
    });
  });

  it('keeps deterministic jitter bounded around the base backoff', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T10:00:00.000Z'));
    const governor = createPollGovernor({
      bucketCapacity: 5,
      refillTokens: 5,
      refillIntervalMs: 1_000,
      cacheTtlMs: 5_000,
      initialBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      jitterRatio: 0.25,
      rng: () => 1,
      now: () => Date.now(),
    });

    governor.recordFailure('acct_a');
    const backoffUntil = Date.parse(governor.getState('acct_a').backoffUntil ?? '');

    expect(backoffUntil - Date.now()).toBe(1_250);
  });
});

describe('Retry-After handling', () => {
  it('parses numeric seconds and HTTP-date values', () => {
    const baseNow = Date.parse('2026-06-05T10:00:00.000Z');
    expect(parseRetryAfter('3', baseNow)).toBe(baseNow + 3_000);
    expect(parseRetryAfter('Fri, 05 Jun 2026 10:00:10 GMT', baseNow)).toBe(baseNow + 10_000);
    expect(parseRetryAfter('not a retry value', baseNow)).toBeUndefined();
  });

  it('honors Retry-After seconds and HTTP-date errors before normal backoff', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T10:00:00.000Z'));
    const governor = createTestGovernor();

    governor.recordFailure('acct_a', { retryAfter: '4' });
    expect(governor.shouldPoll('acct_a')).toMatchObject({
      allowed: false,
      reason: 'retry-after',
      nextPollAt: new Date('2026-06-05T10:00:04.000Z').toISOString(),
    });

    vi.advanceTimersByTime(4_000);
    governor.recordFailure('acct_a', {
      retryAfter: 'Fri, 05 Jun 2026 10:00:12 GMT',
    });
    expect(governor.shouldPoll('acct_a')).toMatchObject({
      allowed: false,
      reason: 'retry-after',
      nextPollAt: new Date('2026-06-05T10:00:12.000Z').toISOString(),
    });
  });
});

describe('cache freshness and stale state', () => {
  it('returns fresh cached data without allowing a quota-burning poll', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T10:00:00.000Z'));
    const governor = createTestGovernor();

    governor.recordResult('acct_a', { value: 42 });

    expect(governor.getCachedResult('acct_a')).toEqual({ value: 42 });
    expect(governor.shouldPoll('acct_a')).toMatchObject({
      allowed: false,
      reason: 'cache-fresh',
      cached: true,
    });
    expect(governor.getState('acct_a')).toMatchObject({
      cache: {
        isFresh: true,
        cachedAt: new Date('2026-06-05T10:00:00.000Z').toISOString(),
        expiresAt: new Date('2026-06-05T10:00:05.000Z').toISOString(),
      },
    });
  });

  it('marks cached data stale after TTL and allows polling when budget permits', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T10:00:00.000Z'));
    const governor = createTestGovernor();

    governor.recordResult('acct_a', { value: 42 });
    vi.advanceTimersByTime(5_001);

    expect(governor.getCachedResult('acct_a')).toBeUndefined();
    expect(governor.getState('acct_a').cache?.isFresh).toBe(false);
    expect(governor.shouldPoll('acct_a')).toMatchObject({ allowed: true, reason: 'allowed' });
  });
});

describe('typed errors', () => {
  it('rejects invalid account ids with typed governor errors', () => {
    const governor = createTestGovernor();

    expect(() => governor.shouldPoll('')).toThrow(PollGovernorError);
  });
});
