import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpResponse, http } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NormalizedMetric } from 'shared-schema';
import type { AdapterContext } from 'adapter-core';

import { ClaudeOAuthCollector, createClaudeOAuthCollector } from './collector';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const ACCOUNT_ID = 'acct_claude_1';
const OAUTH_TOKEN = 'sk-ant-oat01-secret-LOGCHECK-0123456789';
const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
});

afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

function fixedNow(): number {
  return NOW_MS;
}

function makeContext(): {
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
  return {
    ctx: {
      credentials: { get: vi.fn(async () => undefined) },
      pollGovernor: { isKillSwitchEnabled: vi.fn(() => false) },
      logger: { info, warn, error },
      emitDrift,
    },
    info,
    warn,
    error,
    emitDrift,
  };
}

async function writeClaudeCredentials(home: string, token = OAUTH_TOKEN): Promise<string> {
  const claudeDir = join(home, '.claude');
  await mkdir(claudeDir, { recursive: true });
  const credentialsPath = join(claudeDir, '.credentials.json');
  await writeFile(
    credentialsPath,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: token,
        refreshToken: 'refresh-token-not-used',
        expiresAt: NOW_MS + 3_600_000,
      },
    }),
    'utf8',
  );
  return credentialsPath;
}

async function makeTempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'collector-claude-'));
}

function seedMetric(): NormalizedMetric {
  return {
    provider: 'claude',
    accountId: ACCOUNT_ID,
    metricType: 'utilization_pct',
    tier: 'undocumented',
    unit: 'percent',
    value: 44,
    resetAt: '2026-06-05T12:00:00.000Z',
    lastCheckedAt: '2026-06-05T09:00:00.000Z',
    isStale: false,
    source: 'cli',
    confidence: 'medium',
  };
}

describe('ClaudeOAuthCollector contract identity', () => {
  it('exposes undocumented CLI-tier collector metadata', () => {
    const collector = createClaudeOAuthCollector({ accountId: ACCOUNT_ID, now: fixedNow });

    expect(collector.id).toBe('claude-oauth');
    expect(collector.provider).toBe('claude');
    expect(collector.tier).toBe('undocumented');
    expect(collector.runtime).toBe('cli');
    expect(collector.killSwitchKey).toBe('collector.claude-oauth.disabled');
  });
});

describe('ClaudeOAuthCollector OAuth usage harvest', () => {
  it('reads Claude Code credentials, calls /api/oauth/usage with OAuth beta header, and emits utilization windows', async () => {
    const home = await makeTempHome();
    await writeClaudeCredentials(home);
    const seenHeaders: Array<Record<string, string>> = [];
    server.use(
      http.get(USAGE_URL, ({ request }) => {
        seenHeaders.push({
          authorization: request.headers.get('authorization') ?? '',
          anthropicBeta: request.headers.get('anthropic-beta') ?? '',
        });
        return HttpResponse.json(
          {
            five_hour: {
              utilization: 0.625,
              resets_at: '2026-06-05T15:00:00.000Z',
            },
            seven_day: {
              utilization_pct: 81.25,
              resets_at: '2026-06-12T00:00:00.000Z',
            },
          },
          {
            headers: {
              'anthropic-ratelimit-unified-remaining': '1200',
              'anthropic-ratelimit-unified-reset': '2026-06-05T10:30:00.000Z',
            },
          },
        );
      }),
    );
    const collector = createClaudeOAuthCollector({ accountId: ACCOUNT_ID, homeDir: home, now: fixedNow });
    const { ctx, info, warn, error, emitDrift } = makeContext();

    const metrics = await collector.fetchUsage(ctx);

    expect(seenHeaders).toEqual([
      { authorization: `Bearer ${OAUTH_TOKEN}`, anthropicBeta: 'oauth-2025-04-20' },
    ]);
    expect(metrics).toEqual([
      expect.objectContaining({
        provider: 'claude',
        accountId: ACCOUNT_ID,
        metricType: 'utilization_pct',
        tier: 'undocumented',
        unit: 'percent',
        value: 62.5,
        resetAt: '2026-06-05T15:00:00.000Z',
        lastCheckedAt: NOW_ISO,
        isStale: false,
        source: 'cli',
        confidence: 'medium',
      }),
      expect.objectContaining({
        metricType: 'utilization_pct',
        value: 81.25,
        resetAt: '2026-06-12T00:00:00.000Z',
      }),
      expect.objectContaining({
        metricType: 'tokens',
        unit: 'tokens',
        value: 1200,
        resetAt: '2026-06-05T10:30:00.000Z',
        confidence: 'low',
      }),
    ]);
    expect(() => NormalizedMetric.array().parse(metrics)).not.toThrow();
    expect(JSON.stringify(metrics)).not.toContain(OAUTH_TOKEN);
    expect(JSON.stringify([info.mock.calls, warn.mock.calls, error.mock.calls])).not.toContain(OAUTH_TOKEN);
    expect(emitDrift).not.toHaveBeenCalled();
  });

  it('never includes the raw OAuth token in output metadata on missing credentials', async () => {
    const home = await makeTempHome();
    const collector = createClaudeOAuthCollector({ accountId: ACCOUNT_ID, homeDir: home, now: fixedNow });
    const { ctx, info, warn, error } = makeContext();

    const metrics = await collector.fetchUsage(ctx);

    expect(metrics).toEqual([]);
    expect(JSON.stringify([metrics, info.mock.calls, warn.mock.calls, error.mock.calls])).not.toContain('sk-ant-oat01-');
  });
});

describe('ClaudeOAuthCollector stale recovery', () => {
  it('emits drift and returns stale last-good metrics when the undocumented schema changes', async () => {
    const collector = new ClaudeOAuthCollector({
      accountId: ACCOUNT_ID,
      initialLastGood: [seedMetric()],
      now: fixedNow,
    });
    const { ctx, emitDrift } = makeContext();

    const metrics = collector.parse({ fiveHour: { used: 1, limit: 2 } }, ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true, confidence: 'low' }]);
    expect(emitDrift).toHaveBeenCalledTimes(1);
    expect(emitDrift).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: 'claude-oauth',
        killSwitchKey: 'collector.claude-oauth.disabled',
        raw: { fiveHour: { used: 1, limit: 2 } },
        recoveredMetrics: [{ ...seedMetric(), isStale: true, confidence: 'low' }],
      }),
    );
  });

  it('marks stale and adds a reauth-required hint without crashing on expired OAuth token 401', async () => {
    const home = await makeTempHome();
    await writeClaudeCredentials(home);
    server.use(
      http.get(USAGE_URL, () => HttpResponse.json({ error: 'expired' }, { status: 401 })),
    );
    const collector = createClaudeOAuthCollector({
      accountId: ACCOUNT_ID,
      homeDir: home,
      initialLastGood: [seedMetric()],
      now: fixedNow,
    });
    const { ctx, warn } = makeContext();

    const metrics = await collector.fetchUsage(ctx);

    expect(metrics).toEqual([{ ...seedMetric(), isStale: true, confidence: 'low' }]);
    expect(collector.reauthRequired).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('reauth required'),
      expect.objectContaining({ adapterId: 'claude-oauth', reauthRequired: true }),
    );
    expect(JSON.stringify([metrics, warn.mock.calls])).not.toContain(OAUTH_TOKEN);
  });
});
