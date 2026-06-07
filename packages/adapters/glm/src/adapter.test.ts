import { describe, expect, it, vi } from 'vitest';
import { NormalizedMetric } from 'shared-schema';
import { createPollGovernor, type PollGovernor } from 'poll-governor';
import type { AdapterContext } from 'adapter-core';

import {
  createGlmAdapter,
  type FetchResponseLike,
  type GlmAdapterConfig,
} from './adapter';

const QUOTA_URL = 'https://chatglm.cn/api/monitor/usage/quota/limit';
const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const ACCOUNT_ID = 'acct_glm_1';
const API_KEY = 'glm-secret-LOGCHECK-0123456789';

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
    provider: 'glm',
    accountId: ACCOUNT_ID,
    metricType: 'utilization_pct',
    tier: 'undocumented',
    unit: 'percent',
    value: 42,
    lastCheckedAt: '2026-06-05T09:00:00.000Z',
    isStale: false,
    source: 'server',
    confidence: 'medium',
    ...overrides,
  } as NormalizedMetric;
}

function baseConfig(
  governor: PollGovernor<NormalizedMetric[]>,
  overrides: Partial<GlmAdapterConfig> = {},
): GlmAdapterConfig {
  return {
    accountId: ACCOUNT_ID,
    governor,
    now: fixedNow,
    quotaUrl: QUOTA_URL,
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

describe('GlmAdapter contract identity', () => {
  it('exposes undocumented server-tier adapter metadata', () => {
    const adapter = createGlmAdapter(baseConfig(makeGovernor()));

    expect(adapter.id).toBe('glm');
    expect(adapter.provider).toBe('glm');
    expect(adapter.tier).toBe('undocumented');
    expect(adapter.runtime).toBe('server');
    expect(adapter.killSwitchKey).toBe('adapter.glm.disabled');
  });
});

describe('GlmAdapter quota harvest (200)', () => {
  it('calls the undocumented quota endpoint and authenticates with the raw key only', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ utilization_pct: 25, balance: 12.5, reset_at: '2026-06-06T00:00:00.000Z' }),
    );
    const adapter = createGlmAdapter(baseConfig(makeGovernor(), { fetchImpl }));
    const { ctx, info, warn, error, emitDrift } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(QUOTA_URL, {
      method: 'GET',
      headers: { authorization: API_KEY },
    });
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(`Bearer ${API_KEY}`);
    expect(metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'glm',
          accountId: ACCOUNT_ID,
          metricType: 'utilization_pct',
          tier: 'undocumented',
          unit: 'percent',
          value: 25,
          resetAt: '2026-06-06T00:00:00.000Z',
          source: 'server',
          confidence: 'medium',
          isStale: false,
          lastCheckedAt: NOW_ISO,
        }),
        expect.objectContaining({
          metricType: 'balance_usd',
          unit: 'usd',
          value: 12.5,
          confidence: 'low',
        }),
      ]),
    );
    expect(() => NormalizedMetric.array().parse(metrics)).not.toThrow();
    expect(emitDrift).not.toHaveBeenCalled();
    const logged = JSON.stringify([
      ...info.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
    ]);
    expect(logged).not.toContain(API_KEY);
  });

  it('calculates utilization_pct when the undocumented body has used and limit', () => {
    const adapter = createGlmAdapter(baseConfig(makeGovernor()));
    const { ctx } = makeContext();

    const metrics = adapter.parse({ used: 125, limit: 500, resetAt: 1780700400000 }, ctx);

    expect(metrics).toEqual([
      expect.objectContaining({
        metricType: 'utilization_pct',
        unit: 'percent',
        value: 25,
        resetAt: '2026-06-05T23:00:00.000Z',
        confidence: 'medium',
      }),
    ]);
  });
});

describe('GlmAdapter drift firewall (G7)', () => {
  it('returns stale last-good with low confidence and emits drift on quota shape changes', () => {
    const adapter = createGlmAdapter(
      baseConfig(makeGovernor(), { initialLastGood: [seedMetric()] }),
    );
    const { ctx, emitDrift, warn } = makeContext();

    const metrics = adapter.parse({ utilizationPercent: 25 }, ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true, confidence: 'low' }]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('parse drift'),
      expect.objectContaining({ adapterId: 'glm', killSwitchKey: 'adapter.glm.disabled' }),
    );
    expect(emitDrift).toHaveBeenCalledTimes(1);
    expect(emitDrift).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: 'glm',
        killSwitchKey: 'adapter.glm.disabled',
        raw: { utilizationPercent: 25 },
        recoveredMetrics: [{ ...seedMetric(), isStale: true, confidence: 'low' }],
      }),
    );
  });

  it('enables the adapter kill switch after repeated parse drift and then short-circuits outbound requests', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ utilizationPercent: 25 }));
    const adapter = createGlmAdapter(
      baseConfig(makeGovernor(), {
        fetchImpl,
        initialLastGood: [seedMetric()],
        driftFailureThreshold: 2,
      }),
    );
    const { ctx, emitDrift } = makeContext();

    await adapter.fetchUsage(ctx);
    await adapter.fetchUsage(ctx);
    const afterDisabled = await adapter.fetchUsage(ctx);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(afterDisabled).toEqual([{ ...seedMetric(), isStale: true, confidence: 'low' }]);
    expect(emitDrift).toHaveBeenCalledTimes(2);
    expect(ctx.pollGovernor.isKillSwitchEnabled).toHaveBeenCalledWith('adapter.glm.disabled');
  });
});
