import { describe, expect, it, vi } from 'vitest';

import type { SweepAccount, SweepAccountResult } from './sweep';
import {
  type PersistedSweepState,
  type StorageArea,
  SWEEP_STATE_KEY,
  runResumableSweep,
} from './service-worker-core';

function createMemoryStorage(seed?: Record<string, unknown>): {
  storage: StorageArea;
  raw: Map<string, unknown>;
} {
  const raw = new Map<string, unknown>(Object.entries(seed ?? {}));
  const storage: StorageArea = {
    async get(key) {
      return raw.get(key);
    },
    async set(key, value) {
      raw.set(key, value);
    },
    async remove(key) {
      raw.delete(key);
    },
  };
  return { storage, raw };
}

function account(accountId: string): SweepAccount {
  return {
    accountId,
    provider: 'claude',
    tenantId: 'tenant-1',
    deviceId: 'device-1',
    cookieDomain: 'claude.ai',
    cookies: [],
  };
}

function result(accountId: string): SweepAccountResult {
  return {
    accountId,
    provider: 'claude',
    pushed: true,
    metricCount: 1,
    reauth: false,
    domFallbackUsed: false,
    blocked: false,
  };
}

const accounts = [account('a'), account('b'), account('c')];

describe('runResumableSweep', () => {
  it('sweeps every account in order on a fresh run and clears state at the end', async () => {
    const { storage, raw } = createMemoryStorage();
    const swept: string[] = [];

    const results = await runResumableSweep({
      storage,
      accounts,
      sweepAccount: async (a) => {
        swept.push(a.accountId);
        return result(a.accountId);
      },
      now: () => 1000,
      newRunId: () => 'run-1',
    });

    expect(swept).toEqual(['a', 'b', 'c']);
    expect(results.map((r) => r.accountId)).toEqual(['a', 'b', 'c']);
    // State is removed after a complete run.
    expect(raw.has(SWEEP_STATE_KEY)).toBe(false);
  });

  it('checkpoints completed accounts after each account for SW resume', async () => {
    const { storage } = createMemoryStorage();
    const checkpoints: number[] = [];

    await runResumableSweep({
      storage: {
        ...storage,
        set: async (key, value) => {
          if (key === SWEEP_STATE_KEY) {
            checkpoints.push((value as PersistedSweepState).completed.length);
          }
          await storage.set(key, value);
        },
      },
      accounts,
      sweepAccount: async (a) => result(a.accountId),
      now: () => 1000,
      newRunId: () => 'run-1',
    });

    // Initial write (0) + a checkpoint after each of the 3 accounts (1,2,3).
    expect(checkpoints).toEqual([0, 1, 2, 3]);
  });

  it('resumes an interrupted run by skipping already-completed accounts', async () => {
    const seededState: PersistedSweepState = {
      runId: 'run-1',
      startedAt: 1000,
      order: ['a', 'b', 'c'],
      completed: ['a', 'b'],
    };
    const { storage, raw } = createMemoryStorage({ [SWEEP_STATE_KEY]: seededState });
    const swept: string[] = [];

    const results = await runResumableSweep({
      storage,
      accounts,
      sweepAccount: async (a) => {
        swept.push(a.accountId);
        return result(a.accountId);
      },
    });

    // Only the remaining account is swept on resume.
    expect(swept).toEqual(['c']);
    expect(results.map((r) => r.accountId)).toEqual(['c']);
    expect(raw.has(SWEEP_STATE_KEY)).toBe(false);
  });

  it('discards stale state and starts fresh when the account set changed', async () => {
    const seededState: PersistedSweepState = {
      runId: 'old-run',
      startedAt: 1,
      order: ['x', 'y'], // different account set than current a/b/c
      completed: ['x'],
    };
    const { storage } = createMemoryStorage({ [SWEEP_STATE_KEY]: seededState });
    const swept: string[] = [];

    await runResumableSweep({
      storage,
      accounts,
      sweepAccount: async (a) => {
        swept.push(a.accountId);
        return result(a.accountId);
      },
      now: () => 2000,
      newRunId: () => 'run-2',
    });

    expect(swept).toEqual(['a', 'b', 'c']);
  });

  it('does not re-sweep when every account was already completed', async () => {
    const seededState: PersistedSweepState = {
      runId: 'run-1',
      startedAt: 1000,
      order: ['a', 'b', 'c'],
      completed: ['a', 'b', 'c'],
    };
    const { storage, raw } = createMemoryStorage({ [SWEEP_STATE_KEY]: seededState });
    const sweepAccount = vi.fn(async (a: SweepAccount) => result(a.accountId));

    const results = await runResumableSweep({ storage, accounts, sweepAccount });

    expect(sweepAccount).not.toHaveBeenCalled();
    expect(results).toEqual([]);
    expect(raw.has(SWEEP_STATE_KEY)).toBe(false);
  });
});
