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

const DEFAULT_QUOTA_URL = 'https://chatglm.cn/api/monitor/usage/quota/limit';

const ADAPTER_ID = 'glm';
const KILL_SWITCH_KEY = 'adapter.glm.disabled';
const PROVIDER = 'glm';
const TIER: AdapterTier = 'undocumented';
const RUNTIME: AdapterRuntime = 'server';
const DEFAULT_DRIFT_FAILURE_THRESHOLD = 3;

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

export interface GlmAdapterConfig {
  readonly accountId: string;
  readonly governor: PollGovernor<NormalizedMetric[]>;
  readonly provider?: string;
  readonly credentialKey?: string;
  readonly quotaUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly initialLastGood?: NormalizedMetric[];
  readonly driftFailureThreshold?: number;
}

export type GlmRawQuota = z.infer<typeof QuotaSchema>;

const ResetInfoSchema = z.union([z.string().datetime({ offset: true }), z.number().finite()]);

const DirectUtilizationQuotaSchema = z
  .object({
    utilization_pct: z.number().finite().min(0).max(100),
    balance: z.number().finite().nonnegative().optional(),
    reset_at: ResetInfoSchema.optional(),
    resetAt: ResetInfoSchema.optional(),
  })
  .strict();

const UsageLimitQuotaSchema = z
  .object({
    used: z.number().finite().nonnegative(),
    limit: z.number().finite().positive(),
    balance: z.number().finite().nonnegative().optional(),
    reset_at: ResetInfoSchema.optional(),
    resetAt: ResetInfoSchema.optional(),
  })
  .strict();

const QuotaSchema = z.union([DirectUtilizationQuotaSchema, UsageLimitQuotaSchema]);

export class GlmAdapter implements ProviderAdapter {
  public readonly id = ADAPTER_ID;
  public readonly tier = TIER;
  public readonly runtime = RUNTIME;
  public readonly killSwitchKey = KILL_SWITCH_KEY;

  public readonly accountId: string;
  public readonly provider: string;
  public readonly credentialKey: string;

  private readonly governor: PollGovernor<NormalizedMetric[]>;
  private readonly quotaUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly driftFailureThreshold: number;
  private lastGood: NormalizedMetric[];
  private consecutiveDriftFailures = 0;
  private locallyDisabled = false;

  public constructor(config: GlmAdapterConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.credentialKey = config.credentialKey ?? `glm:${config.accountId}:api_key`;
    this.governor = config.governor;
    this.quotaUrl = config.quotaUrl ?? DEFAULT_QUOTA_URL;
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.lastGood = config.initialLastGood ? freezeMetrics([...config.initialLastGood]) : [];
    this.driftFailureThreshold = Math.max(
      1,
      Math.trunc(config.driftFailureThreshold ?? DEFAULT_DRIFT_FAILURE_THRESHOLD),
    );
  }

  public async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey) || this.locallyDisabled) {
      ctx.logger.warn('glm adapter kill switch enabled', {
        adapterId: this.id,
        killSwitchKey: this.killSwitchKey,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    const decision = this.governor.shouldPoll(this.accountId);
    if (!decision.allowed) {
      const cached = this.governor.getCachedResult(this.accountId);
      if (cached !== undefined) {
        return cached;
      }
      ctx.logger.info('glm poll suppressed by governor', {
        adapterId: this.id,
        reason: decision.reason,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    const apiKey = await ctx.credentials.get(this.credentialKey);
    if (apiKey === undefined || apiKey.length === 0) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('glm adapter missing credential', {
        adapterId: this.id,
        credentialKey: this.credentialKey,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(this.quotaUrl, {
        method: 'GET',
        headers: { authorization: apiKey },
      });
    } catch (error: unknown) {
      this.governor.recordFailure(this.accountId, error);
      ctx.logger.warn('glm quota poll threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after') ?? undefined;
      this.governor.recordFailure(this.accountId, { retryAfter });
      ctx.logger.warn('glm rate limited (429)', {
        adapterId: this.id,
        retryAfter,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    if (!response.ok) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('glm quota poll non-ok', {
        adapterId: this.id,
        status: response.status,
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch (error: unknown) {
      this.governor.recordFailure(this.accountId, error);
      ctx.logger.warn('glm quota response json parse threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return this.markStaleLowConfidence(this.lastGood);
    }

    const failuresBeforeParse = this.consecutiveDriftFailures;
    const metrics = this.parse(raw, ctx);
    if (this.consecutiveDriftFailures > failuresBeforeParse) {
      return metrics;
    }

    this.governor.recordResult(this.accountId, metrics);
    return metrics;
  }

  public parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[] {
    const parsed = QuotaSchema.safeParse(raw);
    if (!parsed.success) {
      return this.handleDrift(raw, parsed.error, ctx);
    }

    const metrics = this.metricsFromQuota(parsed.data);
    this.consecutiveDriftFailures = 0;
    this.lastGood = metrics;
    return metrics;
  }

  private metricsFromQuota(quota: GlmRawQuota): NormalizedMetric[] {
    const lastCheckedAt = new Date(this.now()).toISOString();
    const resetAt = readResetAt(quota);
    const utilization = 'utilization_pct' in quota
      ? quota.utilization_pct
      : Math.min(100, (quota.used / quota.limit) * 100);

    const metrics: NormalizedMetric[] = [
      this.buildMetric({
        metricType: 'utilization_pct',
        unit: 'percent',
        value: roundMetricValue(utilization),
        lastCheckedAt,
        resetAt,
        confidence: 'medium',
      }),
    ];

    if (quota.balance !== undefined) {
      metrics.push(
        this.buildMetric({
          metricType: 'balance_usd',
          unit: 'usd',
          value: quota.balance,
          lastCheckedAt,
          resetAt,
          confidence: 'low',
        }),
      );
    }

    return freezeMetrics(metrics);
  }

  private buildMetric(input: {
    metricType: NormalizedMetric['metricType'];
    unit: string;
    value: number;
    lastCheckedAt: string;
    confidence: NormalizedMetric['confidence'];
    resetAt?: string | undefined;
  }): NormalizedMetric {
    const metric = NormalizedMetric.parse({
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
      ...(input.resetAt !== undefined ? { resetAt: input.resetAt } : {}),
    });
    return Object.freeze(metric) as NormalizedMetric;
  }

  private handleDrift(
    raw: unknown,
    error: unknown,
    ctx?: AdapterContext,
  ): NormalizedMetric[] {
    this.consecutiveDriftFailures += 1;
    if (this.consecutiveDriftFailures >= this.driftFailureThreshold) {
      this.locallyDisabled = true;
    }

    const recovered = this.markStaleLowConfidence(this.lastGood);
    this.lastGood = recovered;

    ctx?.logger.warn('glm adapter parse drift detected', {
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
    return freezeMetrics(
      metrics.map((metric) => ({
        ...metric,
        isStale: true,
        confidence: 'low' as const,
      })),
    );
  }
}

export function createGlmAdapter(config: GlmAdapterConfig): GlmAdapter {
  return new GlmAdapter(config);
}

function readResetAt(quota: GlmRawQuota): string | undefined {
  const rawResetAt = quota.reset_at ?? quota.resetAt;
  if (rawResetAt === undefined) {
    return undefined;
  }
  if (typeof rawResetAt === 'number') {
    return new Date(rawResetAt).toISOString();
  }
  return rawResetAt;
}

function roundMetricValue(value: number): number {
  return Math.round(value * 100) / 100;
}

function freezeMetrics(metrics: NormalizedMetric[]): NormalizedMetric[] {
  const frozenMetrics = metrics.map((metric) => Object.freeze(metric) as NormalizedMetric);
  return Object.freeze(frozenMetrics) as NormalizedMetric[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

const defaultFetch: FetchLike = async (url, init) => {
  return fetch(url, init);
};
