/* global fetch */
import { z } from 'zod';
import { NormalizedMetric } from 'shared-schema';
import type {
  AdapterContext,
  AdapterRuntime,
  AdapterTier,
  ProviderAdapter,
} from 'adapter-core';

export const CLAUDE_WEB_USAGE_URL = 'https://claude.ai/api/organizations/usage';

const COLLECTOR_ID = 'claude-web';
const PROVIDER = 'claude';
const TIER: AdapterTier = 'undocumented';
const RUNTIME: AdapterRuntime = 'extension';
const KILL_SWITCH_KEY = 'collector.claude-web.disabled';

export interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: 'manual' | 'follow' | 'error';
  },
) => Promise<FetchResponseLike>;

export interface ClaudeWebCollectorConfig {
  readonly accountId: string;
  readonly provider?: string;
  readonly sessionCredentialKey?: string;
  readonly usageUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly initialLastGood?: NormalizedMetric[];
}

export interface ClaudeWebCollectionResult {
  readonly metrics: NormalizedMetric[];
  readonly reauth: boolean;
}

export type ClaudeWebUsagePayload = z.infer<typeof ClaudeWebUsagePayloadSchema>;

const IsoDateTime = z.string().datetime({ offset: true });

const UsageWindowSchema = z
  .object({
    utilization_pct: z.number().finite().min(0).max(100),
    reset_at: IsoDateTime,
  })
  .strict();

const ClaudeWebUsagePayloadSchema = z
  .object({
    utilization: z
      .object({
        five_hour: UsageWindowSchema,
        seven_day: UsageWindowSchema,
      })
      .strict(),
  })
  .strict();

export class ClaudeWebCollector implements ProviderAdapter {
  public readonly id = COLLECTOR_ID;
  public readonly tier = TIER;
  public readonly runtime = RUNTIME;
  public readonly killSwitchKey = KILL_SWITCH_KEY;

  public readonly accountId: string;
  public readonly provider: string;
  public readonly sessionCredentialKey: string;

  private readonly usageUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private lastGood: NormalizedMetric[];

  public constructor(config: ClaudeWebCollectorConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.sessionCredentialKey =
      config.sessionCredentialKey ?? `claude-web:${config.accountId}:session_cookie`;
    this.usageUrl = config.usageUrl ?? CLAUDE_WEB_USAGE_URL;
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.lastGood = config.initialLastGood ? freezeMetrics([...config.initialLastGood]) : [];
  }

  public async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    const result = await this.fetchUsageWithHints(ctx);
    return result.metrics;
  }

  public async fetchUsageWithHints(ctx: AdapterContext): Promise<ClaudeWebCollectionResult> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey)) {
      ctx.logger.warn('claude web collector kill switch enabled', {
        adapterId: this.id,
        killSwitchKey: this.killSwitchKey,
      });
      return { metrics: this.markStale(this.lastGood), reauth: false };
    }

    const sessionCookie = await ctx.credentials.get(this.sessionCredentialKey);
    if (sessionCookie === undefined || sessionCookie.length === 0) {
      ctx.logger.warn('claude web collector missing logged-in session', {
        adapterId: this.id,
        reauth: true,
      });
      return { metrics: this.markStale(this.lastGood), reauth: true };
    }

    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(this.usageUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          accept: 'application/json',
          cookie: sessionCookie,
        },
      });
    } catch (error: unknown) {
      ctx.logger.warn('claude web usage poll threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return { metrics: this.markStale(this.lastGood), reauth: false };
    }

    if (isReauthResponse(response)) {
      ctx.logger.warn('claude web session requires reauth', {
        adapterId: this.id,
        status: response.status,
        reauth: true,
      });
      return { metrics: this.markStale(this.lastGood), reauth: true };
    }

    if (!response.ok) {
      ctx.logger.warn('claude web usage poll non-ok', {
        adapterId: this.id,
        status: response.status,
      });
      return { metrics: this.markStale(this.lastGood), reauth: false };
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch (error: unknown) {
      ctx.logger.warn('claude web usage json parse threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return { metrics: this.markStale(this.lastGood), reauth: true };
    }

    return { metrics: this.parse(raw, ctx), reauth: false };
  }

  public parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[] {
    const parsed = ClaudeWebUsagePayloadSchema.safeParse(raw);
    if (!parsed.success) {
      return this.handleDrift(raw, parsed.error, ctx);
    }

    const metrics = this.metricsFromPayload(parsed.data);
    this.lastGood = metrics;
    return metrics;
  }

  private metricsFromPayload(payload: ClaudeWebUsagePayload): NormalizedMetric[] {
    const lastCheckedAt = new Date(this.now()).toISOString();
    const metrics = [
      this.buildUtilizationMetric(payload.utilization.five_hour, lastCheckedAt),
      this.buildUtilizationMetric(payload.utilization.seven_day, lastCheckedAt),
    ];
    return freezeMetrics(metrics);
  }

  private buildUtilizationMetric(
    window: z.infer<typeof UsageWindowSchema>,
    lastCheckedAt: string,
  ): NormalizedMetric {
    const metric = NormalizedMetric.parse({
      provider: this.provider,
      accountId: this.accountId,
      metricType: 'utilization_pct',
      tier: this.tier,
      unit: 'percent',
      value: roundMetricValue(window.utilization_pct),
      resetAt: window.reset_at,
      lastCheckedAt,
      isStale: false,
      source: this.runtime,
      confidence: 'high',
    });
    return Object.freeze(metric) as NormalizedMetric;
  }

  private handleDrift(
    raw: unknown,
    error: unknown,
    ctx?: AdapterContext,
  ): NormalizedMetric[] {
    const recovered = this.markStale(this.lastGood);
    ctx?.logger.warn('claude web collector parse drift detected', {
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

  private markStale(metrics: NormalizedMetric[]): NormalizedMetric[] {
    return freezeMetrics(metrics.map((metric) => ({ ...metric, isStale: true })));
  }
}

export function createClaudeWebCollector(
  config: ClaudeWebCollectorConfig,
): ClaudeWebCollector {
  return new ClaudeWebCollector(config);
}

function isReauthResponse(response: FetchResponseLike): boolean {
  if (response.status === 401 || response.status === 403) {
    return true;
  }
  if (response.status >= 300 && response.status < 400) {
    return true;
  }
  const contentType = response.headers.get('content-type') ?? '';
  return response.ok && contentType.length > 0 && !contentType.includes('application/json');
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
