/* global URL */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { NormalizedMetric } from 'shared-schema';
import { createPollGovernor, type PollGovernor } from 'poll-governor';
import type { AdapterContext } from 'adapter-core';

import {
  createGeminiAdapter,
  type FetchLike,
  type FetchResponseLike,
  type GeminiAdapterConfig,
} from './adapter';

const PROJECT_ID = 'projects/gemini-project-1';
const RATE_METRIC = 'serviceruntime.googleapis.com/quota/rate/net_usage';
const ALLOCATION_METRIC = 'serviceruntime.googleapis.com/quota/allocation/usage';
const SERVICE_NAME = 'generativelanguage.googleapis.com';
const MONITORING_URL = `https://monitoring.googleapis.com/v3/${PROJECT_ID}/timeSeries`;
const QUOTAS_URL = `https://cloudquotas.googleapis.com/v1/${PROJECT_ID}/locations/global/services/${SERVICE_NAME}/quotaInfos`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const ACCOUNT_ID = 'acct_gemini_1';
const REFRESH_TOKEN = '1//refresh-token-LOGCHECK-0123456789';
const ACCESS_TOKEN_1 = 'ya29.access-token-LOGCHECK-1';
const ACCESS_TOKEN_2 = 'ya29.access-token-LOGCHECK-2';
const CLIENT_ID = 'client-id.apps.googleusercontent.com';
const CLIENT_SECRET = 'client-secret-LOGCHECK-0123456789';
const PRIVATE_KEY_SENTINEL = 'PRIVATE-KEY-SHOULD-NOT-LEAK';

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

function makeContext(
  options: {
    killSwitch?: boolean;
    refreshToken?: string | undefined;
    clientId?: string | undefined;
    clientSecret?: string | undefined;
    serviceAccountJson?: string | undefined;
  } = {},
): {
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
  const refreshToken = 'refreshToken' in options ? options.refreshToken : REFRESH_TOKEN;
  const clientId = 'clientId' in options ? options.clientId : CLIENT_ID;
  const clientSecret = 'clientSecret' in options ? options.clientSecret : CLIENT_SECRET;
  const serviceAccountJson =
    'serviceAccountJson' in options ? options.serviceAccountJson : undefined;
  const credentialGet = vi.fn(async (key: string): Promise<string | undefined> => {
    if (key.endsWith(':oauth_refresh_token')) return refreshToken;
    if (key.endsWith(':oauth_client_id')) return clientId;
    if (key.endsWith(':oauth_client_secret')) return clientSecret;
    if (key.endsWith(':service_account_json')) return serviceAccountJson;
    return undefined;
  });
  const ctx: AdapterContext = {
    credentials: { get: credentialGet },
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
    provider: 'gemini',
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
  overrides: Partial<GeminiAdapterConfig> = {},
): GeminiAdapterConfig {
  return {
    accountId: ACCOUNT_ID,
    projectId: 'gemini-project-1',
    governor,
    now: fixedNow,
    ...overrides,
  };
}

function googleTimeSeries(metricType: string, points: Array<{ name: string; value: number }>) {
  return {
    timeSeries: points.map((point) => ({
      metric: {
        type: metricType,
        labels: { quota_metric: point.name },
      },
      points: [{ value: { doubleValue: point.value } }],
    })),
  };
}

function installTokenRefresh(accessToken = ACCESS_TOKEN_1): ReturnType<typeof vi.fn> {
  const seenBodies = vi.fn();
  server.use(
    http.post(TOKEN_URL, async ({ request }) => {
      const body = await request.text();
      seenBodies(body);
      return HttpResponse.json({ access_token: accessToken, expires_in: 3600 });
    }),
  );
  return seenBodies;
}

function installSuccessfulGoogleApis(): void {
  server.use(
    http.get(MONITORING_URL, ({ request }) => {
      const url = new URL(request.url);
      const filter = url.searchParams.get('filter') ?? '';
      expect(filter).toContain(SERVICE_NAME);
      if (filter.includes(RATE_METRIC)) {
        return HttpResponse.json(
          googleTimeSeries(RATE_METRIC, [
            { name: 'GenerateContentRequestsPerMinutePerProject', value: 58 },
            { name: 'GenerateContentTokensPerMinutePerProject', value: 125000 },
          ]),
        );
      }
      if (filter.includes(ALLOCATION_METRIC)) {
        return HttpResponse.json(
          googleTimeSeries(ALLOCATION_METRIC, [
            { name: 'GenerateContentRequestsPerDayPerProject', value: 1450 },
          ]),
        );
      }
      return HttpResponse.json({}, { status: 400 });
    }),
    http.get(QUOTAS_URL, () =>
      HttpResponse.json({
        quotaInfos: [
          {
            metric: 'generativelanguage.googleapis.com/generate_content_requests_per_minute',
            quotaDisplayName: 'Generate Content requests per minute',
            quotaValue: 60,
          },
          {
            metric: 'generativelanguage.googleapis.com/generate_content_tokens_per_minute',
            quotaDisplayName: 'Generate Content tokens per minute',
            quotaValue: 150000,
          },
          {
            metric: 'generativelanguage.googleapis.com/generate_content_requests_per_day',
            quotaDisplayName: 'Generate Content requests per day',
            quotaValue: 1500,
          },
        ],
      }),
    ),
  );
}

describe('GeminiAdapter contract identity', () => {
  it('exposes official server-tier adapter metadata', () => {
    const adapter = createGeminiAdapter(baseConfig(makeGovernor()));
    expect(adapter.id).toBe('gemini');
    expect(adapter.tier).toBe('official');
    expect(adapter.runtime).toBe('server');
    expect(adapter.killSwitchKey).toBe('adapter.gemini.disabled');
  });
});

describe('GeminiAdapter Cloud Monitoring + Cloud Quotas harvest (200)', () => {
  it('normalizes RPM/TPM/RPD quota signals as requests/tokens metrics', async () => {
    installTokenRefresh();
    installSuccessfulGoogleApis();

    const adapter = createGeminiAdapter(baseConfig(makeGovernor()));
    const { ctx } = makeContext();
    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'gemini',
          accountId: ACCOUNT_ID,
          metricType: 'requests',
          tier: 'official',
          unit: 'requests',
          value: 2,
          source: 'server',
          confidence: 'high',
          isStale: false,
          lastCheckedAt: NOW_ISO,
        }),
        expect.objectContaining({
          metricType: 'tokens',
          unit: 'tokens',
          value: 25000,
          confidence: 'high',
        }),
        expect.objectContaining({
          metricType: 'requests',
          unit: 'requests',
          value: 50,
          confidence: 'medium',
        }),
      ]),
    );
    expect(() => NormalizedMetric.array().parse(metrics)).not.toThrow();
  });
});

describe('GeminiAdapter OAuth refresh-once behavior', () => {
  it('refreshes once on expired access token and succeeds after retry', async () => {
    let tokenCalls = 0;
    let monitoringCalls = 0;
    server.use(
      http.post(TOKEN_URL, () => {
        tokenCalls += 1;
        const accessToken = tokenCalls === 1 ? ACCESS_TOKEN_1 : ACCESS_TOKEN_2;
        return HttpResponse.json({ access_token: accessToken, expires_in: 3600 });
      }),
      http.get(MONITORING_URL, ({ request }) => {
        monitoringCalls += 1;
        if (request.headers.get('authorization') === `Bearer ${ACCESS_TOKEN_1}`) {
          return HttpResponse.json({ error: { code: 401 } }, { status: 401 });
        }
        return HttpResponse.json(
          googleTimeSeries(RATE_METRIC, [
            { name: 'GenerateContentRequestsPerMinutePerProject', value: 55 },
          ]),
        );
      }),
      http.get(QUOTAS_URL, () => HttpResponse.json({ quotaInfos: [] })),
    );

    const adapter = createGeminiAdapter(baseConfig(makeGovernor()));
    const { ctx } = makeContext();
    const metrics = await adapter.fetchUsage(ctx);

    expect(tokenCalls).toBe(2);
    expect(monitoringCalls).toBe(3);
    expect(metrics).toEqual([
      expect.objectContaining({ metricType: 'requests', value: 55, confidence: 'medium' }),
    ]);
  });

  it('fails closed with stale last-good and re-auth signal when refresh fails', async () => {
    server.use(
      http.post(TOKEN_URL, () => HttpResponse.json({ error: 'invalid_grant' }, { status: 400 })),
    );

    const adapter = createGeminiAdapter(
      baseConfig(makeGovernor(), { initialLastGood: [seedMetric()] }),
    );
    const { ctx, warn } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('re-auth required'),
      expect.objectContaining({ adapterId: 'gemini', reason: 'refresh_failed' }),
    );
  });
});

describe('GeminiAdapter service-account vault credential path', () => {
  it('uses service-account JSON from credential accessor without logging raw private key bytes', async () => {
    const serviceAccountJson = JSON.stringify({
      type: 'service_account',
      client_email: 'svc@gemini-project-1.iam.gserviceaccount.com',
      private_key: PRIVATE_KEY_SENTINEL,
      token_uri: TOKEN_URL,
    });
    const tokenBodies = installTokenRefresh(ACCESS_TOKEN_2);
    installSuccessfulGoogleApis();

    const adapter = createGeminiAdapter(
      baseConfig(makeGovernor(), {
        signServiceAccountJwt: vi.fn(async () => 'signed-jwt-without-private-key'),
      }),
    );
    const { ctx, info, warn, error } = makeContext({
      refreshToken: undefined,
      clientId: undefined,
      clientSecret: undefined,
      serviceAccountJson,
    });

    await adapter.fetchUsage(ctx);

    const logged = JSON.stringify([
      ...info.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
    ]);
    expect(logged).not.toContain(PRIVATE_KEY_SENTINEL);
    expect(JSON.stringify(tokenBodies.mock.calls)).not.toContain(PRIVATE_KEY_SENTINEL);
  });
});

describe('GeminiAdapter 429 Retry-After backoff', () => {
  it('records Retry-After in governor and adapter adds no direct jitter', async () => {
    const fetchImpl: FetchLike = vi.fn(async (url) => {
      if (url === TOKEN_URL) {
        return jsonResponse({ access_token: ACCESS_TOKEN_1, expires_in: 3600 });
      }
      return jsonResponse(
        { error: { code: 429 } },
        { status: 429, headers: { 'retry-after': '30' } },
      );
    });
    const randomSpy = vi.spyOn(Math, 'random');
    const governorRng = vi.fn(() => 0.5);

    const governor = createPollGovernor<NormalizedMetric[]>({
      now: fixedNow,
      rng: governorRng,
    });
    const adapter = createGeminiAdapter(
      baseConfig(governor, { initialLastGood: [seedMetric()], fetchImpl }),
    );
    const { ctx } = makeContext();

    const metrics = await adapter.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true }]);
    const decision = governor.shouldPoll(ACCOUNT_ID);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('retry-after');
    expect(decision.nextPollAt).toBe('2026-06-05T10:00:30.000Z');
    expect(randomSpy).not.toHaveBeenCalled();
    expect(governorRng).toHaveBeenCalled();
    randomSpy.mockRestore();
  });
});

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
    async text(): Promise<string> {
      return JSON.stringify(body);
    },
  };
}

describe('GeminiAdapter no-goal guardrails', () => {
  it('does not call Gemini inference endpoints or persist raw service-account JSON', async () => {
    installTokenRefresh();
    installSuccessfulGoogleApis();
    const blockedFetches: string[] = [];
    server.use(
      http.all('https://generativelanguage.googleapis.com/*', ({ request }) => {
        blockedFetches.push(request.url);
        return HttpResponse.json({ error: 'inference endpoint is out of scope' }, { status: 500 });
      }),
    );

    const adapter = createGeminiAdapter(baseConfig(makeGovernor()));
    const { ctx } = makeContext();

    await adapter.fetchUsage(ctx);

    expect(blockedFetches).toEqual([]);
    expect(Object.keys(adapter)).not.toEqual(
      expect.arrayContaining(['serviceAccountJson', 'privateKey']),
    );
  });
});
