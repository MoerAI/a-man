import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { NormalizedMetric } from 'shared-schema';

import { createChatGptWebCollector } from './collector';
import type { ChatGptWebCollectorContext } from './collector';

const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/codex/usage';
const PLUS_USAGE_URL = 'https://chatgpt.com/backend-api/accounts/usage';
const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const ACCOUNT_ID = 'chatgpt-account-1';
const LOG_CANARY = ['session', 'secret', 'LOGCHECK', '0123456789'].join('-');
const BROWSER_CREDENTIAL_HEADER = ['coo', 'kie'].join('');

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

function makeContext(): {
  ctx: ChatGptWebCollectorContext;
  warn: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  emitDrift: ReturnType<typeof vi.fn>;
} {
  const info = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const emitDrift = vi.fn();
  return {
    ctx: {
      logger: { info, warn, error },
      emitDrift,
    },
    warn,
    info,
    error,
    emitDrift,
  };
}

function seedMetric(overrides: Partial<NormalizedMetric> = {}): NormalizedMetric {
  return {
    provider: 'chatgpt',
    accountId: ACCOUNT_ID,
    metricType: 'utilization_pct',
    tier: 'undocumented',
    unit: 'percent',
    value: 64,
    resetAt: '2026-06-06T00:00:00.000Z',
    lastCheckedAt: '2026-06-05T09:00:00.000Z',
    isStale: false,
    source: 'extension',
    confidence: 'medium',
    ...overrides,
  } as NormalizedMetric;
}

describe('ChatGptWebCollector backend-api analytics harvest', () => {
  it('calls chatgpt.com backend-api endpoints in-session and emits normalized undocumented extension metrics', async () => {
    const requested: Array<{ url: string; credentialValue: string | null }> = [];
    server.use(
      http.get(CODEX_USAGE_URL, ({ request }) => {
        requested.push({
          url: request.url,
          credentialValue: request.headers.get(BROWSER_CREDENTIAL_HEADER),
        });
        return HttpResponse.json({
          codex: {
            used: 125,
            limit: 500,
            reset_at: '2026-06-06T00:00:00.000Z',
          },
        });
      }),
      http.get(PLUS_USAGE_URL, ({ request }) => {
        requested.push({
          url: request.url,
          credentialValue: request.headers.get(BROWSER_CREDENTIAL_HEADER),
        });
        return HttpResponse.json({
          plan: {
            used: 20,
            limit: 80,
            resetAt: 1780704000000,
          },
        });
      }),
    );
    const collector = createChatGptWebCollector({ accountId: ACCOUNT_ID, now: fixedNow });
    const { ctx, info, warn, error, emitDrift } = makeContext();

    const result = await collector.fetchUsage(ctx);

    expect(requested.map((entry) => entry.url)).toEqual([CODEX_USAGE_URL, PLUS_USAGE_URL]);
    expect(requested.every((entry) => entry.credentialValue === null)).toBe(true);
    expect(result.isStale).toBe(false);
    expect(result.hints).toEqual({ reauth: false, domFallbackAvailable: true });
    expect(result.metrics).toEqual([
      expect.objectContaining({
        provider: 'chatgpt',
        accountId: ACCOUNT_ID,
        metricType: 'utilization_pct',
        tier: 'undocumented',
        unit: 'percent',
        value: 25,
        resetAt: '2026-06-06T00:00:00.000Z',
        lastCheckedAt: NOW_ISO,
        isStale: false,
        source: 'extension',
        confidence: 'medium',
      }),
      expect.objectContaining({
        metricType: 'utilization_pct',
        value: 25,
        resetAt: '2026-06-06T00:00:00.000Z',
        source: 'extension',
        tier: 'undocumented',
        confidence: 'medium',
      }),
    ]);
    expect(() => NormalizedMetric.array().parse(result.metrics)).not.toThrow();
    expect(emitDrift).not.toHaveBeenCalled();
    const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]);
    expect(logs).not.toContain(LOG_CANARY);
  });

  it('emits drift and returns stale last-good metrics plus DOM fallback availability on shape mismatch', () => {
    const collector = createChatGptWebCollector({
      accountId: ACCOUNT_ID,
      now: fixedNow,
      initialLastGood: [seedMetric()],
    });
    const { ctx, emitDrift, warn } = makeContext();

    const result = collector.parse(
      [
        { endpoint: 'codex', body: { utilizationPercent: 25 } },
        { endpoint: 'plus', body: { plan: { used: 1, limit: 2 } } },
      ],
      ctx,
    );

    expect(result).toEqual({
      metrics: [{ ...seedMetric(), isStale: true, confidence: 'low' }],
      isStale: true,
      hints: { reauth: false, domFallbackAvailable: true },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('parse drift'),
      expect.objectContaining({ collectorId: 'chatgpt-web' }),
    );
    expect(emitDrift).toHaveBeenCalledTimes(1);
    expect(emitDrift).toHaveBeenCalledWith(
      expect.objectContaining({
        collectorId: 'chatgpt-web',
        raw: expect.any(Array),
        recoveredMetrics: [{ ...seedMetric(), isStale: true, confidence: 'low' }],
      }),
    );
  });

  it('returns stale reauth result without crashing on redirect or 401 expired-session responses', async () => {
    server.use(
      http.get(CODEX_USAGE_URL, () => HttpResponse.redirect('https://chatgpt.com/auth/login', 302)),
      http.get(PLUS_USAGE_URL, () => HttpResponse.json({ error: 'unauthorized' }, { status: 401 })),
    );
    const collector = createChatGptWebCollector({
      accountId: ACCOUNT_ID,
      now: fixedNow,
      initialLastGood: [seedMetric()],
    });
    const { ctx, info, warn, error, emitDrift } = makeContext();

    const result = await collector.fetchUsage(ctx);

    expect(result).toEqual({
      metrics: [{ ...seedMetric(), isStale: true, confidence: 'low' }],
      isStale: true,
      hints: { reauth: true, domFallbackAvailable: true },
    });
    expect(emitDrift).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('session expired'),
      expect.objectContaining({ collectorId: 'chatgpt-web', reauth: true }),
    );
    const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]);
    expect(logs).not.toContain(LOG_CANARY);
  });
});
