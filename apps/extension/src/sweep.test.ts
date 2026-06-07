import { describe, expect, it, vi } from 'vitest';
import type { NormalizedMetric, PushBatch } from 'shared-schema';

import type { CookieRecord, CookieStore } from './cookie-swap';
import type { CollectorResult } from './collectors';
import type { PushResult } from './push';
import { type SweepAccount, type SweepDependencies, runSweep, sweepAccount } from './sweep';

function metric(accountId: string): NormalizedMetric {
  return {
    provider: 'claude',
    accountId,
    metricType: 'utilization_pct',
    tier: 'undocumented',
    unit: 'percent',
    value: 12,
    lastCheckedAt: '2026-06-05T22:00:00Z',
    isStale: false,
    source: 'extension',
    confidence: 'high',
  } as NormalizedMetric;
}

function collectorResult(account: SweepAccount): CollectorResult {
  return {
    metrics: [metric(account.accountId)],
    reauth: false,
    isStale: false,
    domFallbackUsed: false,
  };
}

function account(accountId: string, value: string): SweepAccount {
  return {
    accountId,
    provider: 'claude',
    tenantId: 'tenant-1',
    deviceId: 'device-1',
    cookieDomain: 'claude.ai',
    cookies: [{ name: 'sessionKey', value, domain: 'claude.ai', path: '/' }],
  };
}

/** Cookie store that records the cookie value present when collect runs. */
function trackingCookieStore(initial: CookieRecord[]): {
  store: CookieStore;
  current(): string | undefined;
} {
  const jar = new Map<string, CookieRecord>();
  for (const c of initial) {
    jar.set(c.name, c);
  }
  const store: CookieStore = {
    async getAll() {
      return [...jar.values()];
    },
    async set(cookie) {
      jar.set(cookie.name, cookie);
    },
    async remove(target) {
      jar.delete(target.name);
    },
  };
  return { store, current: () => jar.get('sessionKey')?.value };
}

describe('sweepAccount', () => {
  it('swaps cookies, collects, pushes, and restores the original session', async () => {
    const { store, current } = trackingCookieStore([
      { name: 'sessionKey', value: 'ORIGINAL', domain: 'claude.ai', path: '/' },
    ]);
    const acct = account('acct-B', 'ACCT-B-COOKIE');
    let cookieDuringCollect: string | undefined;

    const deps: SweepDependencies = {
      cookieStore: store,
      collect: async (a) => {
        cookieDuringCollect = current();
        return collectorResult(a);
      },
      push: async () => ({ ok: true, status: 200, blocked: false }),
    };

    const result = await sweepAccount(acct, deps);

    expect(cookieDuringCollect).toBe('ACCT-B-COOKIE');
    expect(current()).toBe('ORIGINAL'); // restored after sweep
    expect(result).toMatchObject({ accountId: 'acct-B', pushed: true, metricCount: 1 });
  });

  it('does not push when no metrics are collected', async () => {
    const { store } = trackingCookieStore([]);
    const push = vi.fn<[PushBatch, SweepAccount], Promise<PushResult>>(async () => ({
      ok: true,
      status: 200,
      blocked: false,
    }));

    const result = await sweepAccount(account('acct-A', 'x'), {
      cookieStore: store,
      collect: async () => ({ metrics: [], reauth: true, isStale: true, domFallbackUsed: false }),
      push,
    });

    expect(push).not.toHaveBeenCalled();
    expect(result).toMatchObject({ pushed: false, metricCount: 0, reauth: true });
  });

  it('isolates a thrown collector error into the account result', async () => {
    const { store } = trackingCookieStore([]);
    const result = await sweepAccount(account('acct-A', 'x'), {
      cookieStore: store,
      collect: async () => {
        throw new Error('network down');
      },
      push: async () => ({ ok: true, status: 200, blocked: false }),
    });

    expect(result).toMatchObject({ accountId: 'acct-A', pushed: false, error: 'network down' });
  });
});

describe('runSweep', () => {
  it('processes accounts in order and returns one result per account', async () => {
    const { store } = trackingCookieStore([]);
    const order: string[] = [];

    const deps: SweepDependencies = {
      cookieStore: store,
      collect: async (a) => {
        order.push(a.accountId);
        return collectorResult(a);
      },
      push: async (batch) => {
        // Each batch is scoped to exactly the account being swept.
        expect(batch.metrics[0].accountId).toBe(batch.accountId);
        return { ok: true, status: 200, blocked: false };
      },
    };

    const accounts = [account('first', '1'), account('second', '2'), account('third', '3')];
    const results = await runSweep(accounts, deps);

    expect(order).toEqual(['first', 'second', 'third']);
    expect(results.map((r) => r.accountId)).toEqual(['first', 'second', 'third']);
    expect(results.every((r) => r.pushed)).toBe(true);
  });

  it('continues past a failing account without aborting the rest', async () => {
    const { store } = trackingCookieStore([]);
    const deps: SweepDependencies = {
      cookieStore: store,
      collect: async (a) => {
        if (a.accountId === 'bad') {
          throw new Error('boom');
        }
        return collectorResult(a);
      },
      push: async () => ({ ok: true, status: 200, blocked: false }),
    };

    const results = await runSweep(
      [account('ok-1', '1'), account('bad', '2'), account('ok-2', '3')],
      deps,
    );

    expect(results.map((r) => `${r.accountId}:${r.pushed}`)).toEqual([
      'ok-1:true',
      'bad:false',
      'ok-2:true',
    ]);
  });
});
