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

/** Default Kimi (Moonshot) balance endpoint. Overridable for proxies and tests. */
const DEFAULT_BALANCE_URL = 'https://api.moonshot.cn/v1/users/me/balance';

const ADAPTER_ID = 'kimi';
const KILL_SWITCH_KEY = 'adapter.kimi.disabled';
const PROVIDER = 'kimi';
const TIER: AdapterTier = 'official';
const RUNTIME: AdapterRuntime = 'server';

/**
 * The balance endpoint reports spendable USD, not a live token/request quota,
 * so every harvested balance carries this provenance note for downstream UIs.
 */
const NO_LIVE_QUOTA_NOTE = 'no live quota';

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

/** Construction options for a Kimi provider adapter instance. */
export interface KimiAdapterConfig {
  /** Stable account identifier; isolates poll-governor state and metric provenance. */
  readonly accountId: string;
  /** Poll-governor instance (Task 10) used for budget/backoff/Retry-After/cache. */
  readonly governor: PollGovernor<NormalizedMetric[]>;
  /** Provider label written onto every metric. Defaults to `kimi`. */
  readonly provider?: string;
  /** Credential accessor key resolved via `ctx.credentials.get`. */
  readonly credentialKey?: string;
  /** Balance endpoint (`GET /v1/users/me/balance`). Overridable for self-host/proxy/tests. */
  readonly balanceUrl?: string;
  /** Injectable fetch implementation. Defaults to global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Deterministic clock for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Seed last-good metrics so degradation paths have something to return. */
  readonly initialLastGood?: NormalizedMetric[];
}

/**
 * Balance endpoint body. `available_balance` is the spendable total
 * (`cash_balance + voucher_balance`). `passthrough` keeps forward-compatibility
 * with new fields while a renamed/removed balance field trips the drift
 * firewall (G7).
 */
const BalanceDataSchema = z
  .object({
    available_balance: z.number().finite(),
    voucher_balance: z.number().finite(),
    cash_balance: z.number().finite(),
  })
  .passthrough();

const BalanceSchema = z
  .object({
    data: BalanceDataSchema,
  })
  .passthrough();

const SUFFIX_MULTIPLIERS: Record<string, number> = {
  K: 1_000,
  M: 1_000_000,
  G: 1_000_000_000,
};

function readScaledNumber(raw: string, suffix: string | undefined): number {
  const base = Number(raw);
  if (!Number.isFinite(base)) {
    return Number.NaN;
  }
  if (suffix === undefined || suffix.length === 0) {
    return base;
  }
  return base * (SUFFIX_MULTIPLIERS[suffix.toUpperCase()] ?? 1);
}

/**
 * EC: Kimi 429 rate-limit errors embed `current TPM` and `max TPM` in the
 * message. When both are present, derive a coarse utilization percentage so the
 * dashboard can surface pressure WITHOUT probing inference or fabricating a
 * remaining-token figure. Returns `undefined` when either field is absent or
 * `max TPM` is zero. Confidence stays `low` because it is inferred from a
 * single throttle event, not a measured quota.
 */
export function parseTpmUtilization(
  message: string | null | undefined,
): number | undefined {
  if (message === null || message === undefined) {
    return undefined;
  }

  const currentMatch = /current\s+TPM\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*([KMG])?/i.exec(
    message,
  );
  const maxMatch = /max\s+TPM\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*([KMG])?/i.exec(message);
  if (currentMatch === null || maxMatch === null) {
    return undefined;
  }

  const current = readScaledNumber(currentMatch[1], currentMatch[2]);
  const max = readScaledNumber(maxMatch[1], maxMatch[2]);
  if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0) {
    return undefined;
  }

  const pct = (current / max) * 100;
  return Number.isFinite(pct) && pct >= 0 ? pct : undefined;
}

/** Kimi (Moonshot) official-tier provider adapter (server runtime). */
export class KimiAdapter implements ProviderAdapter {
  public readonly id = ADAPTER_ID;
  public readonly tier = TIER;
  public readonly runtime = RUNTIME;
  public readonly killSwitchKey = KILL_SWITCH_KEY;

  public readonly accountId: string;
  public readonly provider: string;
  public readonly credentialKey: string;

  private readonly governor: PollGovernor<NormalizedMetric[]>;
  private readonly balanceUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private lastGood: NormalizedMetric[];

  public constructor(config: KimiAdapterConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.credentialKey = config.credentialKey ?? `kimi:${config.accountId}:api_key`;
    this.governor = config.governor;
    this.balanceUrl = config.balanceUrl ?? DEFAULT_BALANCE_URL;
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.lastGood = config.initialLastGood ? [...config.initialLastGood] : [];
  }

  public async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey)) {
      ctx.logger.warn('kimi adapter kill switch enabled', {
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
      ctx.logger.info('kimi poll suppressed by governor', {
        adapterId: this.id,
        reason: decision.reason,
      });
      return this.markStale(this.lastGood);
    }

    const apiKey = await ctx.credentials.get(this.credentialKey);
    if (apiKey === undefined || apiKey.length === 0) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('kimi adapter missing credential', {
        adapterId: this.id,
        credentialKey: this.credentialKey,
      });
      return this.markStale(this.lastGood);
    }

    const authHeaders = { Authorization: `Bearer ${apiKey}` };

    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(this.balanceUrl, {
        method: 'GET',
        headers: authHeaders,
      });
    } catch (error: unknown) {
      this.governor.recordFailure(this.accountId, error);
      ctx.logger.warn('kimi usage poll threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return this.markStale(this.lastGood);
    }

    if (response.status === 429) {
      return this.handleRateLimited(ctx, response);
    }

    if (!response.ok) {
      this.governor.recordFailure(this.accountId);
      ctx.logger.warn('kimi usage poll non-ok', {
        adapterId: this.id,
        status: response.status,
      });
      return this.markStale(this.lastGood);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error: unknown) {
      return this.handleDrift(undefined, error, ctx);
    }

    const metrics = this.parse(body, ctx);
    this.governor.recordResult(this.accountId, metrics);
    return metrics;
  }

  public parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[] {
    const parsed = BalanceSchema.safeParse(raw);
    if (!parsed.success) {
      return this.handleDrift(raw, parsed.error, ctx);
    }

    const metric = this.balanceMetric(parsed.data.data.available_balance);
    this.lastGood = [metric];

    // The balance endpoint exposes spend, not a live token/request bucket.
    ctx?.logger.info('kimi balance harvested', {
      adapterId: this.id,
      note: NO_LIVE_QUOTA_NOTE,
    });

    return [metric];
  }

  private async handleRateLimited(
    ctx: AdapterContext,
    response: FetchResponseLike,
  ): Promise<NormalizedMetric[]> {
    const retryAfter = response.headers.get('retry-after') ?? undefined;
    this.governor.recordFailure(this.accountId, { retryAfter });

    let utilization: number | undefined;
    try {
      const body = await response.json();
      utilization = parseTpmUtilization(JSON.stringify(body));
    } catch {
      utilization = undefined;
    }

    if (utilization === undefined) {
      ctx.logger.warn('kimi rate limited (429)', {
        adapterId: this.id,
        retryAfter,
      });
      return this.markStale(this.lastGood);
    }

    ctx.logger.warn('kimi rate limited (429) with inferred TPM utilization', {
      adapterId: this.id,
      retryAfter,
      note: 'inferred from 429 TPM hint',
    });

    // Inferred utilization is an ephemeral low-confidence signal; it does NOT
    // overwrite the balance last-good and never fabricates remaining tokens.
    return [this.utilizationMetric(utilization)];
  }

  private balanceMetric(availableBalance: number): NormalizedMetric {
    return this.buildMetric({
      metricType: 'balance_usd',
      unit: 'usd',
      // Balances may go negative when overdrawn; the frozen schema requires a
      // non-negative value, so clamp the floor at 0.
      value: Math.max(0, availableBalance),
      confidence: 'high',
    });
  }

  private utilizationMetric(percent: number): NormalizedMetric {
    return this.buildMetric({
      metricType: 'utilization_pct',
      unit: 'percent',
      value: Math.max(0, percent),
      confidence: 'low',
    });
  }

  private buildMetric(input: {
    metricType: NormalizedMetric['metricType'];
    unit: string;
    value: number;
    confidence: NormalizedMetric['confidence'];
  }): NormalizedMetric {
    const metric = {
      provider: this.provider,
      accountId: this.accountId,
      metricType: input.metricType,
      tier: this.tier,
      unit: input.unit,
      value: input.value,
      lastCheckedAt: new Date(this.now()).toISOString(),
      isStale: false,
      source: this.runtime,
      confidence: input.confidence,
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

    ctx?.logger.warn('kimi adapter parse drift detected', {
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
    return metrics.map((metric) => ({ ...metric, isStale: true }));
  }
}

/** Factory mirroring `defineAdapter` ergonomics for the Kimi adapter. */
export function createKimiAdapter(config: KimiAdapterConfig): KimiAdapter {
  return new KimiAdapter(config);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

const defaultFetch: FetchLike = async (url, init) => {
  return fetch(url, init);
};
