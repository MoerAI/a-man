import { describe, expect, it, vi } from 'vitest';
import { NormalizedMetric } from 'shared-schema';
import { createPollGovernor, type PollGovernor } from 'poll-governor';
import type { AdapterContext } from 'adapter-core';

import {
  createKimiAdapter,
  parseTpmUtilization,
  type FetchLike,
  type FetchResponseLike,
  type KimiAdapterConfig,
} from './adapter';

const BALANCE_URL = 'https://api.moonshot.cn/v1/users/me/balance';
const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const ACCOUNT_ID = 'acct_kimi_1';
const API_KEY = 'sk-kimi-secret-LOGCHECK-0123456789';

function fixedNow(): number {
  return NOW_MS;
}

function makeGovernor(): PollGovernor<NormalizedMetric[]> {
  return createPollGovernor<NormalizedMetric[]>({ now: fixedNow });
}

function makeContext(options: { killSwitch?: boolean; apiKey?: string | undefined } = {}): {
  ctx: AdapterContext;
  warn: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  emitDrift: ReturnType<typeof vi.fn>;
} {
  const info = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const emitDrift = vi.fn();
  const apiKey = 'apiKey' in options ? options.apiKey : API_KEY;
  const ctx: AdapterContext = {
    credentials: {
      get: vi.fn(async () => apiKey),
    },
    pollGovernor: {
      isKillSwitchEnabled: vi.fn(() => options.killSwitch ?? false),
    },
    logger: { info, warn, error },
    emitDrift,
  };
  return { ctx, warn, info, error, emitDrift };
}

function seedMetric(overrides: Partial<NormalizedMetric> = {}): NormalizedMetric {
  return {
    provider: 'kimi',
    accountId: ACCOUNT_ID,
    metricType: 'balance_usd',
    tier: 'official',
    unit: 'usd',
    value: 12.5,
    lastCheckedAt: '2026-06-05T09:00:00.000Z',
    isStale: false,
    source: 'server',
    confidence: 'high',
    ...overrides,
  } as NormalizedMetric;
}

function baseConfig(
  governor: PollGovernor<NormalizedMetric[]>,
  overrides: Partial<KimiAdapterConfig> = {},
): KimiAdapterConfig {
  return {
    accountId: ACCOUNT_ID,
    governor,
    now: fixedNow,
    ...overrides,
  };
}

function jsonResponse(
  body: unknown,
  options: { status?: number; headers?: Record<string, string> } = {},
): FetchResponseLike {
  const headers = options.headers ?? {};
  const status = options.status ?? 200;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name: string): string | null {
        return headers[name.toLowerCase()] ?? headers[name] ?? null;
      },
    },
    async json(): Promise<unknown> {
      return body;
    },
  };
}

function balanceBody(
  data: Record<string, unknown> = {
    available_balance: 49.58,
    voucher_balance: 0,
    cash_balance: 49.58,
  },
): unknown {
  return { code: 0, data, status: true };
}

describe('parseTpmUtilization', () => {
  it('parses current/max TPM with M suffix into a utilization percent', () => {
    expect(parseTpmUtilization('rate limit: current TPM: 2M, max TPM: 2M')).toBe(100);
  });

  it('handles K/M/G suffixes and plain integers', () => {
    expect(parseTpmUtilization('current TPM: 500K, max TPM: 2M')).toBe(25);
    expect(parseTpmUtilization('current TPM: 1500, max TPM: 3000')).toBe(50);
    expect(parseTpmUtilization('current TPM: 1G, max TPM: 4G')).toBe(25);
  });

  it('is case-insensitive and tolerant of extra whitespace', () => {
    expect(parseTpmUtilization('Current Tpm:   3M ,  Max Tpm:  6M')).toBe(50);
  });

  it('returns undefined when the TPM fields are missing or max is zero', () => {
    expect(parseTpmUtilization('some unrelated error')).toBeUndefined();
    expect(parseTpmUtilization('current TPM: 1M only')).toBeUndefined();
    expect(parseTpmUtilization('current TPM: 1M, max TPM: 0')).toBeUndefined();
    expect(parseTpmUtilization(undefined)).toBeUndefined();
    expect(parseTpmUtilization(null)).toBeUndefined();
  });
});

describe('KimiAdapter contract identity', () => {
  it('exposes official server-tier adapter metadata', () => {
    const adapter = createKimiAdapter(baseConfig(makeGovernor()));
    expect(adapter.id).toBe('kimi');
    expect(adapter.provider).toBe('kimi');
    expect(adapter.tier).toBe('official');
    expect(adapter.runtime).toBe('server');
    expect(adapter.killSwitchKey).toBe('adapter.kimi.disabled');
  });
});

describe('KimiAdapter balance harvest (200)', () => {
  it('emits a single high-confidence balance_usd metric with the no-live-quota note', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => jsonResponse(balanceBody()));
    const adapter = createKimiAdapter(baseConfig(makeGovernor(), { fetchImpl }));
    const { ctx, info } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([
      {
        provider: 'kimi',
        accountId: ACCOUNT_ID,
        metricType: 'balance_usd',
        tier: 'official',
        unit: 'usd',
        value: 49.58,
        lastCheckedAt: NOW_ISO,
        isStale: false,
        source: 'server',
        confidence: 'high',
      },
    ]);
    expect(() => NormalizedMetric.array().parse(metrics)).not.toThrow();
    // The balance endpoint exposes spend, not a live token/request quota.
    expect(info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ adapterId: 'kimi', note: 'no live quota' }),
    );
  });

  it('targets the balance endpoint with a Bearer credential and never logs the key', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => jsonResponse(balanceBody()));
    const adapter = createKimiAdapter(baseConfig(makeGovernor(), { fetchImpl }));
    const { ctx, info, warn, error } = makeContext();

    await adapter.fetchUsage(ctx);

    expect(fetchImpl).toHaveBeenCalledWith(
      BALANCE_URL,
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: `Bearer ${API_KEY}` }),
      }),
    );
    const logged = JSON.stringify([
      ...info.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
    ]);
    expect(logged).not.toContain(API_KEY);
  });

  it('emits only balance_usd metrics (no token/request quota fabrication)', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => jsonResponse(balanceBody()));
    const adapter = createKimiAdapter(baseConfig(makeGovernor(), { fetchImpl }));
    const { ctx } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics.every((m) => m.metricType === 'balance_usd')).toBe(true);
    expect(metrics.some((m) => m.metricType === 'tokens')).toBe(false);
    expect(metrics.some((m) => m.metricType === 'requests')).toBe(false);
  });
});

describe('KimiAdapter 429 TPM utilization inference', () => {
  it('infers a low-confidence utilization_pct metric from the 429 error body', async () => {
    const fetchImpl: FetchLike = vi.fn(async () =>
      jsonResponse(
        { error: { message: 'rate_limit_reached_error: current TPM: 2M, max TPM: 2M' } },
        { status: 429, headers: { 'retry-after': '30' } },
      ),
    );
    const governor = createPollGovernor<NormalizedMetric[]>({
      now: fixedNow,
      rng: vi.fn(() => 0.5),
    });
    const adapter = createKimiAdapter(
      baseConfig(governor, { fetchImpl, initialLastGood: [seedMetric()] }),
    );
    const { ctx } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([
      {
        provider: 'kimi',
        accountId: ACCOUNT_ID,
        metricType: 'utilization_pct',
        tier: 'official',
        unit: 'percent',
        value: 100,
        lastCheckedAt: NOW_ISO,
        isStale: false,
        source: 'server',
        confidence: 'low',
      },
    ]);
    expect(() => NormalizedMetric.array().parse(metrics)).not.toThrow();
    // Governor still owns backoff via Retry-After.
    const decision = governor.shouldPoll(ACCOUNT_ID);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('retry-after');
  });

  it('does not fabricate token/request metrics on the 429 path', async () => {
    const fetchImpl: FetchLike = vi.fn(async () =>
      jsonResponse(
        { error: { message: 'current TPM: 1M, max TPM: 2M' } },
        { status: 429 },
      ),
    );
    const adapter = createKimiAdapter(baseConfig(makeGovernor(), { fetchImpl }));
    const { ctx } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics.some((m) => m.metricType === 'tokens')).toBe(false);
    expect(metrics.some((m) => m.metricType === 'requests')).toBe(false);
    expect(metrics).toEqual([expect.objectContaining({ metricType: 'utilization_pct', value: 50 })]);
  });

  it('returns stale last-good when the 429 body carries no parseable TPM hint', async () => {
    const fetchImpl: FetchLike = vi.fn(async () =>
      jsonResponse({ error: { message: 'too many requests' } }, { status: 429 }),
    );
    const adapter = createKimiAdapter(
      baseConfig(makeGovernor(), { fetchImpl, initialLastGood: [seedMetric()] }),
    );
    const { ctx } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
  });
});

describe('KimiAdapter balance-schema drift firewall', () => {
  it('returns stale last-good and emits drift once when the balance schema changes', async () => {
    const fetchImpl: FetchLike = vi.fn(async () =>
      // `available_balance` renamed -> drift, not a clean degradation.
      jsonResponse(balanceBody({ avail_balance: 10, voucher_balance: 0, cash_balance: 10 })),
    );
    const adapter = createKimiAdapter(
      baseConfig(makeGovernor(), { fetchImpl, initialLastGood: [seedMetric()] }),
    );
    const { ctx, emitDrift } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(emitDrift).toHaveBeenCalledTimes(1);
    expect(emitDrift).toHaveBeenCalledWith(
      expect.objectContaining({ adapterId: 'kimi', killSwitchKey: 'adapter.kimi.disabled' }),
    );
  });
});

describe('KimiAdapter failure paths', () => {
  it('returns stale last-good and never fabricates tokens on a non-ok response', async () => {
    const fetchImpl: FetchLike = vi.fn(async () =>
      jsonResponse({ error: 'server error' }, { status: 500 }),
    );
    const adapter = createKimiAdapter(
      baseConfig(makeGovernor(), { fetchImpl, initialLastGood: [seedMetric()] }),
    );
    const { ctx } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(metrics.some((m) => m.metricType === 'tokens')).toBe(false);
  });

  it('returns stale last-good when the kill switch is enabled without polling', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => jsonResponse(balanceBody()));
    const adapter = createKimiAdapter(
      baseConfig(makeGovernor(), { fetchImpl, initialLastGood: [seedMetric()] }),
    );
    const { ctx } = makeContext({ killSwitch: true });

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails closed to stale last-good when the credential is missing', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => jsonResponse(balanceBody()));
    const adapter = createKimiAdapter(
      baseConfig(makeGovernor(), { fetchImpl, initialLastGood: [seedMetric()] }),
    );
    const { ctx } = makeContext({ apiKey: undefined });

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
