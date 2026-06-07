/* global fetch */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';
import { NormalizedMetric } from 'shared-schema';
import type {
  AdapterContext,
  AdapterRuntime,
  AdapterTier,
  ProviderAdapter,
} from 'adapter-core';

const DEFAULT_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA_HEADER = 'oauth-2025-04-20';

const COLLECTOR_ID = 'claude-oauth';
const KILL_SWITCH_KEY = 'collector.claude-oauth.disabled';
const PROVIDER = 'claude';
const TIER: AdapterTier = 'undocumented';
const RUNTIME: AdapterRuntime = 'cli';

export interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<FetchResponseLike>;

export interface ClaudeOAuthCollectorConfig {
  readonly accountId: string;
  readonly provider?: string;
  readonly usageUrl?: string;
  readonly homeDir?: string;
  readonly credentialsPath?: string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly initialLastGood?: NormalizedMetric[];
}

export interface ClaudeOAuthRawUsage {
  readonly body: unknown;
  readonly rateLimitHeaders?: Record<string, string | null | undefined>;
}

const ResetDateSchema = z.string().datetime({ offset: true });

const UsageWindowSchema = z
  .object({
    utilization: z.number().finite().min(0).max(1).optional(),
    utilization_pct: z.number().finite().min(0).max(100).optional(),
    resets_at: ResetDateSchema.optional(),
    reset_at: ResetDateSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.utilization !== undefined || value.utilization_pct !== undefined,
    {
      message: 'usage window requires utilization or utilization_pct',
    },
  )
  .refine((value) => value.resets_at !== undefined || value.reset_at !== undefined, {
    message: 'usage window requires resets_at',
  });

const OAuthUsageSchema = z
  .object({
    five_hour: UsageWindowSchema.optional(),
    seven_day: UsageWindowSchema.optional(),
  })
  .strict()
  .refine((value) => value.five_hour !== undefined || value.seven_day !== undefined, {
    message: 'usage response requires five_hour or seven_day',
  });

type OAuthUsage = z.infer<typeof OAuthUsageSchema>;
type UsageWindow = z.infer<typeof UsageWindowSchema>;

/** CLI-side Claude Code OAuth collector. Raw OAuth tokens stay local-only. */
export class ClaudeOAuthCollector implements ProviderAdapter {
  public readonly id = COLLECTOR_ID;
  public readonly tier = TIER;
  public readonly runtime = RUNTIME;
  public readonly killSwitchKey = KILL_SWITCH_KEY;

  public readonly accountId: string;
  public readonly provider: string;
  public reauthRequired = false;

  private readonly usageUrl: string;
  private readonly credentialsPath: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private lastGood: NormalizedMetric[];

  public constructor(config: ClaudeOAuthCollectorConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.usageUrl = config.usageUrl ?? DEFAULT_USAGE_URL;
    this.credentialsPath =
      config.credentialsPath ?? join(config.homeDir ?? homedir(), '.claude', '.credentials.json');
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.lastGood = config.initialLastGood ? [...config.initialLastGood] : [];
  }

  public async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey)) {
      ctx.logger.warn('claude oauth collector kill switch enabled', {
        adapterId: this.id,
        killSwitchKey: this.killSwitchKey,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    const token = await this.readLocalOAuthToken(ctx);
    if (token === undefined) {
      ctx.logger.warn('claude oauth credential unavailable', {
        adapterId: this.id,
        credentialsPath: this.credentialsPath,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(this.usageUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': OAUTH_BETA_HEADER,
        },
      });
    } catch (error: unknown) {
      ctx.logger.warn('claude oauth usage poll threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    if (response.status === 401) {
      this.reauthRequired = true;
      ctx.logger.warn('claude oauth reauth required', {
        adapterId: this.id,
        reauthRequired: true,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    if (!response.ok) {
      ctx.logger.warn('claude oauth usage poll non-ok', {
        adapterId: this.id,
        status: response.status,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error: unknown) {
      ctx.logger.warn('claude oauth usage json parse threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    return this.parse(
      {
        body,
        rateLimitHeaders: harvestUnifiedRateLimitHeaders(response.headers),
      },
      ctx,
    );
  }

  public parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[] {
    const rawUsage = isRawUsage(raw) ? raw : { body: raw };
    const parsed = OAuthUsageSchema.safeParse(rawUsage.body);
    if (!parsed.success) {
      return this.handleDrift(raw, parsed.error, ctx);
    }

    const metrics = this.metricsFromUsage(parsed.data, rawUsage.rateLimitHeaders);
    this.reauthRequired = false;
    this.lastGood = metrics;
    return metrics;
  }

  private async readLocalOAuthToken(ctx: AdapterContext): Promise<string | undefined> {
    let text: string;
    try {
      text = await readFile(this.credentialsPath, 'utf8');
    } catch (error: unknown) {
      ctx.logger.warn('claude oauth credentials read failed', {
        adapterId: this.id,
        credentialsPath: this.credentialsPath,
        error: errorMessage(error),
      });
      return undefined;
    }

    try {
      return findOAuthToken(JSON.parse(text));
    } catch (error: unknown) {
      ctx.logger.warn('claude oauth credentials json invalid', {
        adapterId: this.id,
        credentialsPath: this.credentialsPath,
        error: errorMessage(error),
      });
      return undefined;
    }
  }

  private metricsFromUsage(
    usage: OAuthUsage,
    headers: Record<string, string | null | undefined> | undefined,
  ): NormalizedMetric[] {
    const lastCheckedAt = new Date(this.now()).toISOString();
    const metrics: NormalizedMetric[] = [];

    if (usage.five_hour !== undefined) {
      metrics.push(this.utilizationMetric(usage.five_hour, lastCheckedAt));
    }

    if (usage.seven_day !== undefined) {
      metrics.push(this.utilizationMetric(usage.seven_day, lastCheckedAt));
    }

    const remainingUnified = readNonNegativeNumber(
      headers?.['anthropic-ratelimit-unified-remaining'],
    );
    if (remainingUnified !== undefined) {
      metrics.push(
        this.tokenMetric({
          value: remainingUnified,
          lastCheckedAt,
          resetAt: readOptionalReset(headers?.['anthropic-ratelimit-unified-reset']),
        }),
      );
    }

    return metrics;
  }

  private utilizationMetric(window: UsageWindow, lastCheckedAt: string): NormalizedMetric {
    const utilizationPct = window.utilization_pct ?? (window.utilization ?? 0) * 100;
    return NormalizedMetric.parse({
      provider: this.provider,
      accountId: this.accountId,
      metricType: 'utilization_pct',
      tier: this.tier,
      unit: 'percent',
      value: roundMetricValue(utilizationPct),
      resetAt: window.resets_at ?? window.reset_at,
      lastCheckedAt,
      isStale: false,
      source: this.runtime,
      confidence: 'medium',
    });
  }

  private tokenMetric(input: {
    value: number;
    lastCheckedAt: string;
    resetAt?: string | undefined;
  }): NormalizedMetric {
    return NormalizedMetric.parse({
      provider: this.provider,
      accountId: this.accountId,
      metricType: 'tokens',
      tier: this.tier,
      unit: 'tokens',
      value: input.value,
      lastCheckedAt: input.lastCheckedAt,
      isStale: false,
      source: this.runtime,
      confidence: 'low',
      ...(input.resetAt !== undefined ? { resetAt: input.resetAt } : {}),
    });
  }

  private handleDrift(
    raw: unknown,
    error: unknown,
    ctx?: AdapterContext,
  ): NormalizedMetric[] {
    const recovered = this.markStaleLowConfidence(this.lastGood);
    this.lastGood = recovered;

    ctx?.logger.warn('claude oauth collector parse drift detected', {
      adapterId: this.id,
      killSwitchKey: this.killSwitchKey,
    });
    ctx?.emitDrift({
      adapterId: this.id,
      killSwitchKey: this.killSwitchKey,
      raw,
      error,
      recoveredMetrics: recovered,
    });

    return recovered;
  }

  private markStaleLowConfidence(metrics: NormalizedMetric[]): NormalizedMetric[] {
    return metrics.map((metric) => ({
      ...metric,
      isStale: true,
      confidence: 'low' as const,
    }));
  }
}

export function createClaudeOAuthCollector(
  config: ClaudeOAuthCollectorConfig,
): ClaudeOAuthCollector {
  return new ClaudeOAuthCollector(config);
}

function findOAuthToken(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return isClaudeAccessToken(value) ? value : undefined;
  }

  if (typeof value !== 'object' || value === null) {
    return undefined;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const token = findOAuthToken(item);
      if (token !== undefined) {
        return token;
      }
    }
    return undefined;
  }

  const record = value as Record<string, unknown>;
  for (const key of ['accessToken', 'access_token', 'oauthAccessToken', 'token']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && isClaudeAccessToken(candidate)) {
      return candidate;
    }
  }

  for (const nestedValue of Object.values(record)) {
    const token = findOAuthToken(nestedValue);
    if (token !== undefined) {
      return token;
    }
  }

  return undefined;
}

function isClaudeAccessToken(value: string): boolean {
  return value.startsWith('sk-ant-oat01-') || value.startsWith('oat-');
}

function isRawUsage(raw: unknown): raw is ClaudeOAuthRawUsage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  return 'body' in raw;
}

function harvestUnifiedRateLimitHeaders(headers: {
  get(name: string): string | null;
}): Record<string, string | null> {
  return {
    'anthropic-ratelimit-unified-remaining': headers.get(
      'anthropic-ratelimit-unified-remaining',
    ),
    'anthropic-ratelimit-unified-reset': headers.get('anthropic-ratelimit-unified-reset'),
  };
}

function readNonNegativeNumber(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function readOptionalReset(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined || value.length === 0) {
    return undefined;
  }
  return ResetDateSchema.safeParse(value).success ? value : undefined;
}

function roundMetricValue(value: number): number {
  return Math.round(value * 100) / 100;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

const defaultFetch: FetchLike = async (url, init) => {
  return fetch(url, init);
};
