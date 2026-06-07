import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { NormalizedMetric } from 'shared-schema';
import { createPollGovernor, type PollGovernor } from 'poll-governor';
import type { AdapterContext } from 'adapter-core';

import {
  createAnthropicAdapter,
  parseAnthropicReset,
  type AnthropicAdapterConfig,
} from './adapter';

const RATE_LIMIT_URL = 'https://api.anthropic.com/v1/models';
const ADMIN_USAGE_URL =
  'https://api.anthropic.com/v1/organizations/usage_report/messages';
const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const ACCOUNT_ID = 'acct_anthropic_1';
const API_KEY = 'sk-ant-secret-LOGCHECK-0123456789';

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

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
    provider: 'anthropic',
    accountId: ACCOUNT_ID,
    metricType: 'tokens',
    tier: 'official',
    unit: 'tokens',
    value: 5000,
    lastCheckedAt: '2026-06-05T09:00:00.000Z',
    isStale: false,
    source: 'server',
    confidence: 'high',
    ...overrides,
  } as NormalizedMetric;
}

function baseConfig(
  governor: PollGovernor<NormalizedMetric[]>,
  overrides: Partial<AnthropicAdapterConfig> = {},
): AnthropicAdapterConfig {
  return {
    accountId: ACCOUNT_ID,
    governor,
    now: fixedNow,
    ...overrides,
  };
}

describe('parseAnthropicReset', () => {
  it('parses RFC3339 reset timestamps to an absolute epoch-ms instant', () => {
    expect(parseAnthropicReset('2026-06-05T22:00:00Z')).toBe(
      Date.parse('2026-06-05T22:00:00Z'),
    );
    expect(parseAnthropicReset('2026-06-05T10:00:01.250Z')).toBe(
      Date.parse('2026-06-05T10:00:01.250Z'),
    );
    expect(parseAnthropicReset('2026-06-05T22:00:00+00:00')).toBe(
      Date.parse('2026-06-05T22:00:00+00:00'),
    );
  });

  it('returns undefined for empty or unparseable values', () => {
    expect(parseAnthropicReset(undefined)).toBeUndefined();
    expect(parseAnthropicReset(null)).toBeUndefined();
    expect(parseAnthropicReset('')).toBeUndefined();
    expect(parseAnthropicReset('not-a-timestamp')).toBeUndefined();
  });
});

describe('AnthropicAdapter contract identity', () => {
  it('exposes official server-tier adapter metadata', () => {
    const adapter = createAnthropicAdapter(baseConfig(makeGovernor()));
    expect(adapter.id).toBe('anthropic');
    expect(adapter.tier).toBe('official');
    expect(adapter.runtime).toBe('server');
    expect(adapter.killSwitchKey).toBe('adapter.anthropic.disabled');
  });
});

describe('AnthropicAdapter header harvest (200)', () => {
  it('normalizes anthropic-ratelimit remaining/reset headers into tokens + requests metrics', async () => {
    server.use(
      http.get(RATE_LIMIT_URL, () =>
        new HttpResponse(null, {
          status: 200,
          headers: {
            'anthropic-ratelimit-tokens-limit': '20000',
            'anthropic-ratelimit-tokens-remaining': '12000',
            'anthropic-ratelimit-tokens-reset': '2026-06-05T22:00:00Z',
            'anthropic-ratelimit-requests-limit': '60',
            'anthropic-ratelimit-requests-remaining': '58',
            'anthropic-ratelimit-requests-reset': '2026-06-05T10:05:00Z',
          },
        }),
      ),
    );

    const adapter = createAnthropicAdapter(baseConfig(makeGovernor()));
    const { ctx } = makeContext();
    const metrics = await adapter.fetchUsage(ctx);

    const tokens = metrics.find((m) => m.metricType === 'tokens');
    const requests = metrics.find((m) => m.metricType === 'requests');

    expect(tokens).toMatchObject({
      provider: 'anthropic',
      accountId: ACCOUNT_ID,
      metricType: 'tokens',
      tier: 'official',
      unit: 'tokens',
      value: 12000,
      resetAt: '2026-06-05T22:00:00.000Z',
      source: 'server',
      confidence: 'high',
      isStale: false,
      lastCheckedAt: NOW_ISO,
    });
    expect(requests).toMatchObject({
      metricType: 'requests',
      unit: 'requests',
      value: 58,
      resetAt: '2026-06-05T10:05:00.000Z',
      confidence: 'high',
    });

    expect(() => NormalizedMetric.array().parse(metrics)).not.toThrow();
  });

  it('falls back to input-tokens headers when the combined tokens bucket is absent', async () => {
    server.use(
      http.get(RATE_LIMIT_URL, () =>
        new HttpResponse(null, {
          status: 200,
          headers: {
            'anthropic-ratelimit-input-tokens-limit': '10000',
            'anthropic-ratelimit-input-tokens-remaining': '7000',
            'anthropic-ratelimit-input-tokens-reset': '2026-06-05T11:00:00Z',
            'anthropic-ratelimit-requests-remaining': '40',
            'anthropic-ratelimit-requests-reset': '2026-06-05T10:02:00Z',
          },
        }),
      ),
    );

    const adapter = createAnthropicAdapter(baseConfig(makeGovernor()));
    const { ctx } = makeContext();
    const metrics = await adapter.fetchUsage(ctx);

    const tokens = metrics.find((m) => m.metricType === 'tokens');
    expect(tokens).toMatchObject({
      metricType: 'tokens',
      unit: 'tokens',
      value: 7000,
      resetAt: '2026-06-05T11:00:00.000Z',
      confidence: 'high',
    });
  });

  it('never logs the raw API key while polling', async () => {
    server.use(
      http.get(RATE_LIMIT_URL, () =>
        new HttpResponse(null, {
          status: 200,
          headers: {
            'anthropic-ratelimit-tokens-remaining': '12000',
            'anthropic-ratelimit-tokens-reset': '2026-06-05T22:00:00Z',
          },
        }),
      ),
    );

    const adapter = createAnthropicAdapter(baseConfig(makeGovernor()));
    const { ctx, info, warn, error, emitDrift } = makeContext();
    await adapter.fetchUsage(ctx);

    const logged = JSON.stringify([
      ...info.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
    ]);
    expect(logged).not.toContain(API_KEY);
    expect(emitDrift).not.toHaveBeenCalled();
  });
});

describe('AnthropicAdapter 429 Retry-After backoff', () => {
  it('records backoff and returns last-good marked stale, no throw', async () => {
    server.use(
      http.get(RATE_LIMIT_URL, () =>
        new HttpResponse(null, { status: 429, headers: { 'retry-after': '30' } }),
      ),
    );

    const governor = makeGovernor();
    const adapter = createAnthropicAdapter(
      baseConfig(governor, { initialLastGood: [seedMetric()] }),
    );
    const { ctx, warn } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(warn).toHaveBeenCalled();

    const decision = governor.shouldPoll(ACCOUNT_ID);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('retry-after');
    expect(decision.nextPollAt).toBe('2026-06-05T10:00:30.000Z');
  });
});

describe('AnthropicAdapter missing headers graceful degradation', () => {
  it('returns last-good downgraded to confidence:low + stale when no rate headers present', async () => {
    server.use(http.get(RATE_LIMIT_URL, () => new HttpResponse(null, { status: 200 })));

    const adapter = createAnthropicAdapter(
      baseConfig(makeGovernor(), { initialLastGood: [seedMetric()] }),
    );
    const { ctx, emitDrift } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toHaveLength(1);
    expect(metrics[0]?.confidence).toBe('low');
    expect(metrics[0]?.isStale).toBe(true);
    expect(emitDrift).not.toHaveBeenCalled();
  });
});

describe('AnthropicAdapter usage_report historical metric', () => {
  it('parse() summarizes usage_report token totals as a tokens metric (confidence:medium)', () => {
    const adapter = createAnthropicAdapter(baseConfig(makeGovernor()));
    const { ctx } = makeContext();

    const metrics = adapter.parse(
      {
        adminUsage: {
          data: [
            {
              results: [
                { uncached_input_tokens: 1000, output_tokens: 500 },
                { uncached_input_tokens: 200, output_tokens: 300 },
              ],
            },
          ],
          has_more: false,
        },
      },
      ctx,
    );

    const tokens = metrics.find((m) => m.metricType === 'tokens');
    expect(tokens).toMatchObject({
      metricType: 'tokens',
      unit: 'tokens',
      value: 2000,
      confidence: 'medium',
      tier: 'official',
      source: 'server',
    });
    expect(() => NormalizedMetric.array().parse(metrics)).not.toThrow();
  });
});

describe('AnthropicAdapter drift firewall (G7)', () => {
  it('parse() returns last-good + stale and emits drift on renamed usage_report field', () => {
    const adapter = createAnthropicAdapter(
      baseConfig(makeGovernor(), { initialLastGood: [seedMetric()] }),
    );
    const { ctx, emitDrift, warn } = makeContext();

    const drifted = adapter.parse(
      { adminUsage: { data: [{ results: [{ outputTokens: 1234 }] }] } },
      ctx,
    );

    expect(drifted).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(warn).toHaveBeenCalled();
    expect(emitDrift).toHaveBeenCalledTimes(1);
    expect(emitDrift).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: 'anthropic',
        killSwitchKey: 'adapter.anthropic.disabled',
        raw: { adminUsage: { data: [{ results: [{ outputTokens: 1234 }] }] } },
      }),
    );
  });

  it('drifted usage_report over the wire returns last-good stale + drift event', async () => {
    server.use(
      http.get(RATE_LIMIT_URL, () =>
        new HttpResponse(null, {
          status: 200,
          headers: {
            'anthropic-ratelimit-tokens-remaining': '12000',
            'anthropic-ratelimit-tokens-reset': '2026-06-05T22:00:00Z',
          },
        }),
      ),
      http.get(ADMIN_USAGE_URL, () =>
        HttpResponse.json({ data: [{ results: [{ outputTokens: 1234 }] }] }),
      ),
    );

    const adapter = createAnthropicAdapter(
      baseConfig(makeGovernor(), {
        includeAdminUsage: true,
        initialLastGood: [seedMetric()],
      }),
    );
    const { ctx, emitDrift } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(emitDrift).toHaveBeenCalledTimes(1);
  });
});

describe('AnthropicAdapter kill switch + governor gating', () => {
  it('kill switch short-circuits without any network call', async () => {
    const fetchImpl = vi.fn();
    const adapter = createAnthropicAdapter(
      baseConfig(makeGovernor(), {
        initialLastGood: [seedMetric()],
        fetchImpl,
      }),
    );
    const { ctx, warn } = makeContext({ killSwitch: true });

    const metrics = await adapter.fetchUsage(ctx);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(warn).toHaveBeenCalled();
    expect(ctx.pollGovernor.isKillSwitchEnabled).toHaveBeenCalledWith(
      'adapter.anthropic.disabled',
    );
  });

  it('serves fresh cached result without polling when governor blocks', async () => {
    const fetchImpl = vi.fn();
    const governor = makeGovernor();
    governor.recordResult(ACCOUNT_ID, [seedMetric({ value: 7777 })]);

    const adapter = createAnthropicAdapter(baseConfig(governor, { fetchImpl }));
    const { ctx } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(metrics).toEqual([seedMetric({ value: 7777 })]);
  });

  it('fails closed without polling when no API key is available', async () => {
    const fetchImpl = vi.fn();
    const adapter = createAnthropicAdapter(
      baseConfig(makeGovernor(), {
        initialLastGood: [seedMetric()],
        fetchImpl,
      }),
    );
    const { ctx, warn } = makeContext({ apiKey: undefined });

    const metrics = await adapter.fetchUsage(ctx);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(warn).toHaveBeenCalled();
  });
});
