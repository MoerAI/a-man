import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { NormalizedMetric } from 'shared-schema';
import type { AdapterContext } from 'adapter-core';

import {
  CLAUDE_WEB_USAGE_URL,
  createClaudeWebCollector,
  type ClaudeWebCollectorConfig,
} from './collector';

const ACCOUNT_ID = 'acct_claude_web_1';
const SESSION_COOKIE = 'sessionKey=sess-secret-LOGCHECK-0123456789; organization_uuid=org_123';
const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

function fixedNow(): number {
  return NOW_MS;
}

function makeContext(options: { killSwitch?: boolean; sessionCookie?: string | undefined } = {}): {
  ctx: AdapterContext;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  emitDrift: ReturnType<typeof vi.fn>;
} {
  const info = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const emitDrift = vi.fn();
  const sessionCookie = 'sessionCookie' in options ? options.sessionCookie : SESSION_COOKIE;
  const ctx: AdapterContext = {
    credentials: {
      get: vi.fn(async () => sessionCookie),
    },
    pollGovernor: {
      isKillSwitchEnabled: vi.fn(() => options.killSwitch ?? false),
    },
    logger: { info, warn, error },
    emitDrift,
  };
  return { ctx, info, warn, error, emitDrift };
}

function baseConfig(overrides: Partial<ClaudeWebCollectorConfig> = {}): ClaudeWebCollectorConfig {
  return {
    accountId: ACCOUNT_ID,
    now: fixedNow,
    usageUrl: CLAUDE_WEB_USAGE_URL,
    ...overrides,
  };
}

function seedMetric(overrides: Partial<NormalizedMetric> = {}): NormalizedMetric {
  return {
    provider: 'claude',
    accountId: ACCOUNT_ID,
    metricType: 'utilization_pct',
    tier: 'undocumented',
    unit: 'percent',
    value: 64,
    resetAt: '2026-06-05T15:00:00.000Z',
    lastCheckedAt: '2026-06-05T09:00:00.000Z',
    isStale: false,
    source: 'extension',
    confidence: 'high',
    ...overrides,
  } as NormalizedMetric;
}

describe('ClaudeWebCollector contract identity', () => {
  it('exposes undocumented extension-tier collector metadata', () => {
    const collector = createClaudeWebCollector(baseConfig());

    expect(collector.id).toBe('claude-web');
    expect(collector.provider).toBe('claude');
    expect(collector.tier).toBe('undocumented');
    expect(collector.runtime).toBe('extension');
    expect(collector.killSwitchKey).toBe('collector.claude-web.disabled');
  });
});

describe('ClaudeWebCollector usage harvest', () => {
  it('reads the structured usage endpoint with the logged-in session and emits five-hour plus seven-day utilization', async () => {
    const seenCookies: string[] = [];
    server.use(
      http.get(CLAUDE_WEB_USAGE_URL, ({ request }) => {
        seenCookies.push(request.headers.get('cookie') ?? '');
        return HttpResponse.json({
          utilization: {
            five_hour: {
              utilization_pct: 80.25,
              reset_at: '2026-06-05T15:00:00.000Z',
            },
            seven_day: {
              utilization_pct: 33.5,
              reset_at: '2026-06-12T00:00:00.000Z',
            },
          },
        });
      }),
    );
    const collector = createClaudeWebCollector(baseConfig());
    const { ctx, info, warn, error, emitDrift } = makeContext();

    const result = await collector.fetchUsageWithHints(ctx);

    expect(seenCookies).toEqual([SESSION_COOKIE]);
    expect(result.reauth).toBe(false);
    expect(result.metrics).toEqual([
      expect.objectContaining({
        provider: 'claude',
        accountId: ACCOUNT_ID,
        metricType: 'utilization_pct',
        tier: 'undocumented',
        unit: 'percent',
        value: 80.25,
        resetAt: '2026-06-05T15:00:00.000Z',
        source: 'extension',
        confidence: 'high',
        isStale: false,
        lastCheckedAt: NOW_ISO,
      }),
      expect.objectContaining({
        value: 33.5,
        resetAt: '2026-06-12T00:00:00.000Z',
        source: 'extension',
        confidence: 'high',
      }),
    ]);
    expect(() => NormalizedMetric.array().parse(result.metrics)).not.toThrow();
    expect(emitDrift).not.toHaveBeenCalled();
    const output = JSON.stringify({
      metrics: result.metrics,
      logs: [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls],
    });
    expect(output).not.toContain('sess-secret');
    expect(output).not.toContain(SESSION_COOKIE);
  });

  it('fetchUsage returns only the normalized metric array for adapter-core compatibility', async () => {
    server.use(
      http.get(CLAUDE_WEB_USAGE_URL, () =>
        HttpResponse.json({
          utilization: {
            five_hour: { utilization_pct: 10, reset_at: '2026-06-05T15:00:00.000Z' },
            seven_day: { utilization_pct: 20, reset_at: '2026-06-12T00:00:00.000Z' },
          },
        }),
      ),
    );
    const collector = createClaudeWebCollector(baseConfig());
    const { ctx } = makeContext();

    await expect(collector.fetchUsage(ctx)).resolves.toEqual([
      expect.objectContaining({ value: 10 }),
      expect.objectContaining({ value: 20 }),
    ]);
  });
});

describe('ClaudeWebCollector stale and drift behavior', () => {
  it('returns stale last-good, emits drift, and does not crash when the structured JSON shape drifts', async () => {
    server.use(
      http.get(CLAUDE_WEB_USAGE_URL, () =>
        HttpResponse.json({ utilization: { fiveHour: { percent: 80 } } }),
      ),
    );
    const collector = createClaudeWebCollector(
      baseConfig({ initialLastGood: [seedMetric(), seedMetric({ value: 12 })] }),
    );
    const { ctx, emitDrift } = makeContext();

    const result = await collector.fetchUsageWithHints(ctx);

    expect(result).toEqual({
      metrics: [
        { ...seedMetric(), isStale: true },
        { ...seedMetric({ value: 12 }), isStale: true },
      ],
      reauth: false,
    });
    expect(emitDrift).toHaveBeenCalledTimes(1);
    expect(emitDrift).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: 'claude-web',
        killSwitchKey: 'collector.claude-web.disabled',
        raw: { utilization: { fiveHour: { percent: 80 } } },
        recoveredMetrics: [
          { ...seedMetric(), isStale: true },
          { ...seedMetric({ value: 12 }), isStale: true },
        ],
      }),
    );
  });

  it('returns stale last-good with reauth hint on 401 without leaking cookies to logs or metrics', async () => {
    server.use(http.get(CLAUDE_WEB_USAGE_URL, () => new HttpResponse('unauthorized', { status: 401 })));
    const collector = createClaudeWebCollector(baseConfig({ initialLastGood: [seedMetric()] }));
    const { ctx, info, warn, error, emitDrift } = makeContext();

    const result = await collector.fetchUsageWithHints(ctx);

    expect(result).toEqual({ metrics: [{ ...seedMetric(), isStale: true }], reauth: true });
    expect(emitDrift).not.toHaveBeenCalled();
    const output = JSON.stringify({ metrics: result.metrics, logs: [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls] });
    expect(output).toContain('reauth');
    expect(output).not.toContain('sess-secret');
    expect(output).not.toContain(SESSION_COOKIE);
  });

  it('treats an HTML redirect/login response as stale with reauth hint and no parse crash', async () => {
    server.use(
      http.get(CLAUDE_WEB_USAGE_URL, () =>
        new HttpResponse('<html>login</html>', {
          status: 302,
          headers: { location: 'https://claude.ai/login' },
        }),
      ),
    );
    const collector = createClaudeWebCollector(baseConfig({ initialLastGood: [seedMetric()] }));
    const { ctx, emitDrift } = makeContext();

    const result = await collector.fetchUsageWithHints(ctx);

    expect(result).toEqual({ metrics: [{ ...seedMetric(), isStale: true }], reauth: true });
    expect(emitDrift).not.toHaveBeenCalled();
  });
});
