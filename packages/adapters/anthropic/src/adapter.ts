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

/** Default Anthropic base host. Overridable for self-host proxies and tests. */
const DEFAULT_RATE_LIMIT_URL = 'https://api.anthropic.com/v1/models';
const DEFAULT_ADMIN_USAGE_URL =
  'https://api.anthropic.com/v1/organizations/usage_report/messages';
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

const ADAPTER_ID = 'anthropic';
const KILL_SWITCH_KEY = 'adapter.anthropic.disabled';
const PROVIDER = 'anthropic';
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

/** Construction options for an Anthropic provider adapter instance. */
export interface AnthropicAdapterConfig {
  /** Stable account identifier; isolates poll-governor state and metric provenance. */
  readonly accountId: string;
  /** Poll-governor instance (Task 10) used for budget/backoff/Retry-After/cache. */
  readonly governor: PollGovernor<NormalizedMetric[]>;
  /** Provider label written onto every metric. Defaults to `anthropic`. */
  readonly provider?: string;
  /** Credential accessor key resolved via `ctx.credentials.get`. */
  readonly credentialKey?: string;
  /** Token-free endpoint whose response carries `anthropic-ratelimit-*` headers (EC3). */
  readonly rateLimitUrl?: string;
  /** Admin `usage_report/messages` endpoint for optional historical token usage. */
  readonly adminUsageUrl?: string;
  /** When true, also fetch + Zod-guard the Admin usage_report body. Defaults to false. */
  readonly includeAdminUsage?: boolean;
  /** `anthropic-version` header value. Defaults to `2023-06-01`. */
  readonly anthropicVersion?: string;
  /** Injectable fetch implementation. Defaults to global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Deterministic clock for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Seed last-good metrics so degradation paths have something to return. */
  readonly initialLastGood?: NormalizedMetric[];
}

/** Internal raw shape `parse` consumes after a successful poll. */
export interface AnthropicRawUsage {
  readonly rateLimitHeaders?: Record<string, string | null | undefined>;
  readonly adminUsage?: unknown;
}

/**
 * Admin `usage_report/messages` body. Each daily/period bucket holds `results`
 * with per-window token counters. `passthrough` keeps forward-compatibility
 * with new fields while a renamed/removed `output_tokens` trips the drift
 * firewall (G7).
 */
const UsageReportResultSchema = z
  .object({
    output_tokens: z.number().finite(),
    uncached_input_tokens: z.number().finite().optional(),
  })
  .passthrough();

const UsageReportBucketSchema = z
  .object({
    results: z.array(UsageReportResultSchema),
  })
  .passthrough();

const UsageReportSchema = z
  .object({
    data: z.array(UsageReportBucketSchema),
  })
  .passthrough();

/**
 * Parse an Anthropic RFC3339 reset header (`2026-06-05T22:00:00Z`) into an
 * absolute epoch-ms instant. Unlike OpenAI's relative duration strings, these
 * are already absolute timestamps. Returns `undefined` when unparseable.
 */
export function parseAnthropicReset(
  value: string | null | undefined,
): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

function readNonNegativeNumber(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Anthropic official-tier provider adapter (server runtime). */
export class AnthropicAdapter implements ProviderAdapter {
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
  private readonly anthropicVersion: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private lastGood: NormalizedMetric[];

  public constructor(config: AnthropicAdapterConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.credentialKey = config.credentialKey ?? `anthropic:${config.accountId}:api_key`;
    this.governor = config.governor;
    this.rateLimitUrl = config.rateLimitUrl ?? DEFAULT_RATE_LIMIT_URL;
    this.adminUsageUrl = config.adminUsageUrl ?? DEFAULT_ADMIN_USAGE_URL;
    this.includeAdminUsage = config.includeAdminUsage ?? false;
    this.anthropicVersion = config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.lastGood = config.initialLastGood ? [...config.initialLastGood] : [];
  }

  public async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey)) {
      ctx.logger.warn('anthropic adapter kill switch enabled', {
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
      ctx.logger.info('anthropic poll suppressed by governor', {
        adapterId: this.id,
        reason: decision.reason,
      });
      return this.markStale(this.lastGood);
    }

    const apiKey = await ctx.credentials.get(this.credentialKey);
    if (apiKey === undefined || apiKey.length === 0) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('anthropic adapter missing credential', {
        adapterId: this.id,
        credentialKey: this.credentialKey,
      });
      return this.markStale(this.lastGood);
    }

    const authHeaders = {
      'x-api-key': apiKey,
      'anthropic-version': this.anthropicVersion,
    };

    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(this.rateLimitUrl, { headers: authHeaders });
    } catch (error: unknown) {
      this.governor.recordFailure(this.accountId, error);
      ctx.logger.warn('anthropic usage poll threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return this.markStale(this.lastGood);
    }

    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after') ?? undefined;
      this.governor.recordFailure(this.accountId, { retryAfter });
      ctx.logger.warn('anthropic rate limited (429)', {
        adapterId: this.id,
        retryAfter,
      });
      return this.markStale(this.lastGood);
    }

    if (!response.ok) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('anthropic usage poll non-ok', {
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
      const parsed = UsageReportSchema.safeParse(raw.adminUsage);
      if (!parsed.success) {
        return this.handleDrift(raw, parsed.error, ctx);
      }
      metrics.push(this.tokensFromUsageReport(parsed.data));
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
        ctx.logger.warn('anthropic admin usage non-ok', {
          adapterId: this.id,
          status: response.status,
        });
        return undefined;
      }
      return await response.json();
    } catch (error: unknown) {
      ctx.logger.warn('anthropic admin usage threw', {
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

    // Prefer the combined `tokens` bucket; newer models split into
    // input/output token buckets, where input tokens are the binding
    // constraint, so fall back to it when the combined header is absent.
    const combinedTokens = readNonNegativeNumber(
      headers['anthropic-ratelimit-tokens-remaining'],
    );
    if (combinedTokens !== undefined) {
      metrics.push(
        this.buildMetric({
          metricType: 'tokens',
          unit: 'tokens',
          value: combinedTokens,
          resetAt: parseAnthropicReset(headers['anthropic-ratelimit-tokens-reset']),
          lastCheckedAt,
          confidence: 'high',
        }),
      );
    } else {
      const inputTokens = readNonNegativeNumber(
        headers['anthropic-ratelimit-input-tokens-remaining'],
      );
      if (inputTokens !== undefined) {
        metrics.push(
          this.buildMetric({
            metricType: 'tokens',
            unit: 'tokens',
            value: inputTokens,
            resetAt: parseAnthropicReset(
              headers['anthropic-ratelimit-input-tokens-reset'],
            ),
            lastCheckedAt,
            confidence: 'high',
          }),
        );
      }
    }

    const remainingRequests = readNonNegativeNumber(
      headers['anthropic-ratelimit-requests-remaining'],
    );
    if (remainingRequests !== undefined) {
      metrics.push(
        this.buildMetric({
          metricType: 'requests',
          unit: 'requests',
          value: remainingRequests,
          resetAt: parseAnthropicReset(headers['anthropic-ratelimit-requests-reset']),
          lastCheckedAt,
          confidence: 'high',
        }),
      );
    }

    return metrics;
  }

  private tokensFromUsageReport(
    report: z.infer<typeof UsageReportSchema>,
  ): NormalizedMetric {
    let total = 0;
    for (const bucket of report.data) {
      for (const result of bucket.results) {
        total += result.output_tokens + (result.uncached_input_tokens ?? 0);
      }
    }

    return this.buildMetric({
      metricType: 'tokens',
      unit: 'tokens',
      value: Math.max(0, total),
      lastCheckedAt: new Date(this.now()).toISOString(),
      // usage_report aggregates historical API-key traffic, so it is a
      // medium-confidence lagging counter, not a live remaining bucket.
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

    ctx?.logger.warn('anthropic adapter parse drift detected', {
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

/** Factory mirroring `defineAdapter` ergonomics for the Anthropic adapter. */
export function createAnthropicAdapter(
  config: AnthropicAdapterConfig,
): AnthropicAdapter {
  return new AnthropicAdapter(config);
}

function isRawUsage(raw: unknown): raw is AnthropicRawUsage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  return 'rateLimitHeaders' in raw || 'adminUsage' in raw;
}

function harvestRateLimitHeaders(headers: {
  get(name: string): string | null;
}): Record<string, string | null> {
  return {
    'anthropic-ratelimit-requests-limit': headers.get('anthropic-ratelimit-requests-limit'),
    'anthropic-ratelimit-requests-remaining': headers.get(
      'anthropic-ratelimit-requests-remaining',
    ),
    'anthropic-ratelimit-requests-reset': headers.get('anthropic-ratelimit-requests-reset'),
    'anthropic-ratelimit-tokens-limit': headers.get('anthropic-ratelimit-tokens-limit'),
    'anthropic-ratelimit-tokens-remaining': headers.get(
      'anthropic-ratelimit-tokens-remaining',
    ),
    'anthropic-ratelimit-tokens-reset': headers.get('anthropic-ratelimit-tokens-reset'),
    'anthropic-ratelimit-input-tokens-limit': headers.get(
      'anthropic-ratelimit-input-tokens-limit',
    ),
    'anthropic-ratelimit-input-tokens-remaining': headers.get(
      'anthropic-ratelimit-input-tokens-remaining',
    ),
    'anthropic-ratelimit-input-tokens-reset': headers.get(
      'anthropic-ratelimit-input-tokens-reset',
    ),
    'anthropic-ratelimit-output-tokens-limit': headers.get(
      'anthropic-ratelimit-output-tokens-limit',
    ),
    'anthropic-ratelimit-output-tokens-remaining': headers.get(
      'anthropic-ratelimit-output-tokens-remaining',
    ),
    'anthropic-ratelimit-output-tokens-reset': headers.get(
      'anthropic-ratelimit-output-tokens-reset',
    ),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

const defaultFetch: FetchLike = async (url, init) => {
  return fetch(url, init);
};
