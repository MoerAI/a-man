/* global fetch */
import { z } from 'zod';
import { NormalizedMetric } from 'shared-schema';
import type { PollGovernor } from 'poll-governor';
import type {
  AdapterContext,
  AdapterRuntime,
  AdapterTier,
  ProviderAdapter,
} from 'adapter-core';

/** Default OpenAI base host. Overridable for self-host proxies and tests. */
const DEFAULT_RATE_LIMIT_URL = 'https://api.openai.com/v1/models';
const DEFAULT_ADMIN_USAGE_URL = 'https://api.openai.com/v1/usage';

const ADAPTER_ID = 'openai';
const KILL_SWITCH_KEY = 'adapter.openai.disabled';
const PROVIDER = 'openai';
const TIER: AdapterTier = 'official';
const RUNTIME: AdapterRuntime = 'server';

/**
 * Minimal structural response contract the adapter relies on. The global
 * `Response` satisfies it, so MSW-intercepted `fetch` works without casts.
 */
export interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

/** Injectable fetch seam. Defaults to the global `fetch`. */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<FetchResponseLike>;

/** Construction options for an OpenAI provider adapter instance. */
export interface OpenAIAdapterConfig {
  /** Stable account identifier; isolates poll-governor state and metric provenance. */
  readonly accountId: string;
  /** Poll-governor instance (Task 10) used for budget/backoff/Retry-After/cache. */
  readonly governor: PollGovernor<NormalizedMetric[]>;
  /** Provider label written onto every metric. Defaults to `openai`. */
  readonly provider?: string;
  /** Credential accessor key resolved via `ctx.credentials.get`. */
  readonly credentialKey?: string;
  /** Token-free endpoint whose response carries `x-ratelimit-*` headers (EC3). */
  readonly rateLimitUrl?: string;
  /** Admin `/v1/usage` endpoint for optional historical spend. */
  readonly adminUsageUrl?: string;
  /** When true, also fetch + Zod-guard the Admin usage body. Defaults to false. */
  readonly includeAdminUsage?: boolean;
  /** Injectable fetch implementation. Defaults to global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Deterministic clock for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Seed last-good metrics so degradation paths have something to return. */
  readonly initialLastGood?: NormalizedMetric[];
}

/** Internal raw shape `parse` consumes after a successful poll. */
export interface OpenAIRawUsage {
  readonly rateLimitHeaders?: Record<string, string | null | undefined>;
  readonly adminUsage?: unknown;
}

/**
 * Admin `/v1/usage` body. `passthrough` keeps forward-compatibility with new
 * fields while a renamed/removed `total_usage` still trips the drift firewall.
 */
const AdminUsageSchema = z
  .object({ total_usage: z.number().finite() })
  .passthrough();

type ResetUnit = 'h' | 'm' | 's' | 'ms';

const UNIT_MS: Record<ResetUnit, number> = {
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
  ms: 1,
};

const RESET_TOKEN_PATTERN = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;

/**
 * Parse OpenAI duration-style reset headers (`1s`, `6m0s`, `100ms`, `1h0m0s`)
 * into an absolute epoch-ms instant. Returns `undefined` when unparseable.
 */
export function parseOpenAIReset(
  value: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  let totalMs = 0;
  let matched = false;
  for (const match of trimmed.matchAll(RESET_TOKEN_PATTERN)) {
    const amount = Number(match[1]);
    const unit = match[2] as ResetUnit;
    if (!Number.isFinite(amount)) {
      continue;
    }
    totalMs += amount * UNIT_MS[unit];
    matched = true;
  }

  if (matched) {
    return nowMs + totalMs;
  }

  // Defensive fallback: a bare numeric string is treated as seconds.
  const seconds = Number(trimmed);
  return Number.isFinite(seconds) && seconds >= 0 ? nowMs + seconds * 1_000 : undefined;
}

function readNonNegativeNumber(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** OpenAI official-tier provider adapter (server runtime). */
export class OpenAIAdapter implements ProviderAdapter {
  public readonly id = ADAPTER_ID;
  public readonly tier = TIER;
  public readonly runtime = RUNTIME;
  public readonly killSwitchKey = KILL_SWITCH_KEY;

  public readonly accountId: string;
  public readonly provider: string;
  public readonly credentialKey: string;

  private readonly governor: PollGovernor<NormalizedMetric[]>;
  private readonly rateLimitUrl: string;
  private readonly adminUsageUrl: string;
  private readonly includeAdminUsage: boolean;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private lastGood: NormalizedMetric[];

  public constructor(config: OpenAIAdapterConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.credentialKey = config.credentialKey ?? `openai:${config.accountId}:api_key`;
    this.governor = config.governor;
    this.rateLimitUrl = config.rateLimitUrl ?? DEFAULT_RATE_LIMIT_URL;
    this.adminUsageUrl = config.adminUsageUrl ?? DEFAULT_ADMIN_USAGE_URL;
    this.includeAdminUsage = config.includeAdminUsage ?? false;
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.lastGood = config.initialLastGood ? [...config.initialLastGood] : [];
  }

  public async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey)) {
      ctx.logger.warn('openai adapter kill switch enabled', {
        adapterId: this.id,
        killSwitchKey: this.killSwitchKey,
      });
      return this.markStale(this.lastGood);
    }

    const decision = this.governor.shouldPoll(this.accountId);
    if (!decision.allowed) {
      const cached = this.governor.getCachedResult(this.accountId);
      if (cached !== undefined) {
        return cached;
      }
      ctx.logger.info('openai poll suppressed by governor', {
        adapterId: this.id,
        reason: decision.reason,
      });
      return this.markStale(this.lastGood);
    }

    const apiKey = await ctx.credentials.get(this.credentialKey);
    if (apiKey === undefined || apiKey.length === 0) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('openai adapter missing credential', {
        adapterId: this.id,
        credentialKey: this.credentialKey,
      });
      return this.markStale(this.lastGood);
    }

    const authHeaders = { authorization: `Bearer ${apiKey}` };

    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(this.rateLimitUrl, { headers: authHeaders });
    } catch (error: unknown) {
      this.governor.recordFailure(this.accountId, error);
      ctx.logger.warn('openai usage poll threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return this.markStale(this.lastGood);
    }

    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after') ?? undefined;
      this.governor.recordFailure(this.accountId, { retryAfter });
      ctx.logger.warn('openai rate limited (429)', {
        adapterId: this.id,
        retryAfter,
      });
      return this.markStale(this.lastGood);
    }

    if (!response.ok) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('openai usage poll non-ok', {
        adapterId: this.id,
        status: response.status,
      });
      return this.markStale(this.lastGood);
    }

    const rateLimitHeaders = harvestRateLimitHeaders(response.headers);

    let adminUsage: unknown;
    if (this.includeAdminUsage) {
      adminUsage = await this.fetchAdminUsage(ctx, authHeaders);
    }

    const metrics = this.parse({ rateLimitHeaders, adminUsage }, ctx);
    this.governor.recordResult(this.accountId, metrics);
    return metrics;
  }

  public parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[] {
    if (!isRawUsage(raw)) {
      return this.handleDrift(raw, new Error('unexpected raw usage shape'), ctx);
    }

    const metrics: NormalizedMetric[] = [];

    if (raw.rateLimitHeaders !== undefined) {
      metrics.push(...this.metricsFromHeaders(raw.rateLimitHeaders));
    }

    if (raw.adminUsage !== undefined) {
      const parsed = AdminUsageSchema.safeParse(raw.adminUsage);
      if (!parsed.success) {
        return this.handleDrift(raw, parsed.error, ctx);
      }
      metrics.push(this.balanceFromAdminUsage(parsed.data.total_usage));
    }

    if (metrics.length === 0) {
      // Clean response that simply lacked rate-limit headers: degrade, do NOT drift.
      return this.degradeLastGood();
    }

    this.lastGood = metrics;
    return metrics;
  }

  private async fetchAdminUsage(
    ctx: AdapterContext,
    authHeaders: Record<string, string>,
  ): Promise<unknown> {
    try {
      const response = await this.fetchImpl(this.adminUsageUrl, { headers: authHeaders });
      if (!response.ok) {
        ctx.logger.warn('openai admin usage non-ok', {
          adapterId: this.id,
          status: response.status,
        });
        return undefined;
      }
      return await response.json();
    } catch (error: unknown) {
      ctx.logger.warn('openai admin usage threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return undefined;
    }
  }

  private metricsFromHeaders(
    headers: Record<string, string | null | undefined>,
  ): NormalizedMetric[] {
    const nowMs = this.now();
    const lastCheckedAt = new Date(nowMs).toISOString();
    const metrics: NormalizedMetric[] = [];

    const remainingTokens = readNonNegativeNumber(headers['x-ratelimit-remaining-tokens']);
    if (remainingTokens !== undefined) {
      metrics.push(
        this.buildMetric({
          metricType: 'tokens',
          unit: 'tokens',
          value: remainingTokens,
          resetAt: parseOpenAIReset(headers['x-ratelimit-reset-tokens'], nowMs),
          lastCheckedAt,
          confidence: 'high',
        }),
      );
    }

    const remainingRequests = readNonNegativeNumber(headers['x-ratelimit-remaining-requests']);
    if (remainingRequests !== undefined) {
      metrics.push(
        this.buildMetric({
          metricType: 'requests',
          unit: 'requests',
          value: remainingRequests,
          resetAt: parseOpenAIReset(headers['x-ratelimit-reset-requests'], nowMs),
          lastCheckedAt,
          confidence: 'high',
        }),
      );
    }

    return metrics;
  }

  private balanceFromAdminUsage(totalUsageCents: number): NormalizedMetric {
    return this.buildMetric({
      metricType: 'balance_usd',
      unit: 'usd',
      value: Math.max(0, totalUsageCents / 100),
      lastCheckedAt: new Date(this.now()).toISOString(),
      // Admin usage lags ~5min, so historical spend is medium confidence.
      confidence: 'medium',
    });
  }

  private buildMetric(input: {
    metricType: NormalizedMetric['metricType'];
    unit: string;
    value: number;
    lastCheckedAt: string;
    confidence: NormalizedMetric['confidence'];
    resetAt?: number | undefined;
  }): NormalizedMetric {
    const metric = {
      provider: this.provider,
      accountId: this.accountId,
      metricType: input.metricType,
      tier: this.tier,
      unit: input.unit,
      value: input.value,
      lastCheckedAt: input.lastCheckedAt,
      isStale: false,
      source: this.runtime,
      confidence: input.confidence,
      ...(input.resetAt !== undefined
        ? { resetAt: new Date(input.resetAt).toISOString() }
        : {}),
    };
    return NormalizedMetric.parse(metric);
  }

  private handleDrift(
    raw: unknown,
    error: unknown,
    ctx?: AdapterContext,
  ): NormalizedMetric[] {
    const recovered = this.markStale(this.lastGood);
    this.lastGood = recovered;

    ctx?.logger.warn('openai adapter parse drift detected', {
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

  private degradeLastGood(): NormalizedMetric[] {
    const degraded = this.lastGood.map((metric) => ({
      ...metric,
      isStale: true,
      confidence: 'low' as const,
    }));
    this.lastGood = degraded;
    return degraded;
  }

  private markStale(metrics: NormalizedMetric[]): NormalizedMetric[] {
    return metrics.map((metric) => ({ ...metric, isStale: true }));
  }
}

/** Factory mirroring `defineAdapter` ergonomics for the OpenAI adapter. */
export function createOpenAIAdapter(config: OpenAIAdapterConfig): OpenAIAdapter {
  return new OpenAIAdapter(config);
}

function isRawUsage(raw: unknown): raw is OpenAIRawUsage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  return 'rateLimitHeaders' in raw || 'adminUsage' in raw;
}

function harvestRateLimitHeaders(headers: {
  get(name: string): string | null;
}): Record<string, string | null> {
  return {
    'x-ratelimit-limit-requests': headers.get('x-ratelimit-limit-requests'),
    'x-ratelimit-remaining-requests': headers.get('x-ratelimit-remaining-requests'),
    'x-ratelimit-reset-requests': headers.get('x-ratelimit-reset-requests'),
    'x-ratelimit-limit-tokens': headers.get('x-ratelimit-limit-tokens'),
    'x-ratelimit-remaining-tokens': headers.get('x-ratelimit-remaining-tokens'),
    'x-ratelimit-reset-tokens': headers.get('x-ratelimit-reset-tokens'),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

const defaultFetch: FetchLike = async (url, init) => {
  return fetch(url, init);
};
