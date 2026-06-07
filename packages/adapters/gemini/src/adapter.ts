/* global fetch, URL, URLSearchParams */
import { createSign } from 'node:crypto';
import { z } from 'zod';
import { NormalizedMetric } from 'shared-schema';
import type { PollGovernor } from 'poll-governor';
import type {
  AdapterContext,
  AdapterRuntime,
  AdapterTier,
  ProviderAdapter,
} from 'adapter-core';

const DEFAULT_SERVICE_NAME = 'generativelanguage.googleapis.com';
const DEFAULT_LOCATION = 'global';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const RATE_METRIC_TYPE = 'serviceruntime.googleapis.com/quota/rate/net_usage';
const ALLOCATION_METRIC_TYPE = 'serviceruntime.googleapis.com/quota/allocation/usage';

const ADAPTER_ID = 'gemini';
const KILL_SWITCH_KEY = 'adapter.gemini.disabled';
const PROVIDER = 'gemini';
const TIER: AdapterTier = 'official';
const RUNTIME: AdapterRuntime = 'server';

export interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<FetchResponseLike>;

export interface ServiceAccountJwtInput {
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly tokenUri: string;
  readonly scope: string;
  readonly nowSeconds: number;
}

export interface GeminiAdapterConfig {
  readonly accountId: string;
  readonly projectId: string;
  readonly governor: PollGovernor<NormalizedMetric[]>;
  readonly provider?: string;
  readonly serviceName?: string;
  readonly location?: string;
  readonly oauthRefreshTokenKey?: string;
  readonly oauthClientIdKey?: string;
  readonly oauthClientSecretKey?: string;
  readonly serviceAccountJsonKey?: string;
  readonly tokenUrl?: string;
  readonly monitoringBaseUrl?: string;
  readonly quotasBaseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly initialLastGood?: NormalizedMetric[];
  readonly signServiceAccountJwt?: (input: ServiceAccountJwtInput) => Promise<string>;
}

export interface GeminiRawUsage {
  readonly monitoring: readonly unknown[];
  readonly quotas?: unknown;
}

interface AccessTokenState {
  readonly token: string;
  readonly expiresAtMs: number;
}

interface GoogleMetricUsage {
  readonly quotaMetric: string;
  readonly amount: number;
}

type GeminiQuotaKind = 'rpm' | 'tpm' | 'rpd';

interface ClassifiedUsage extends GoogleMetricUsage {
  readonly kind: GeminiQuotaKind;
}

const TokenResponseSchema = z
  .object({
    access_token: z.string().min(1),
    expires_in: z.number().finite().positive().optional(),
  })
  .passthrough();

const MonitoringPointValueSchema = z
  .object({
    doubleValue: z.number().finite().optional(),
    int64Value: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

const MonitoringTimeSeriesSchema = z
  .object({
    metric: z
      .object({
        type: z.string().min(1),
        labels: z.record(z.string()).optional(),
      })
      .passthrough(),
    points: z
      .array(
        z
          .object({ value: MonitoringPointValueSchema })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

const MonitoringListSchema = z
  .object({ timeSeries: z.array(MonitoringTimeSeriesSchema).optional() })
  .passthrough();

type GoogleMonitoringTimeSeriesList = z.infer<typeof MonitoringListSchema>;

const QuotaInfoSchema = z
  .object({
    metric: z.string().optional(),
    quotaDisplayName: z.string().optional(),
    quotaId: z.string().optional(),
    quotaValue: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

const QuotaInfoListSchema = z
  .object({ quotaInfos: z.array(QuotaInfoSchema).optional() })
  .passthrough();

type GoogleQuotaInfoList = z.infer<typeof QuotaInfoListSchema>;

const ServiceAccountSchema = z
  .object({
    type: z.literal('service_account'),
    client_email: z.string().email(),
    private_key: z.string().min(1),
    token_uri: z.string().url().optional(),
  })
  .passthrough();

export class GeminiAdapter implements ProviderAdapter {
  public readonly id = ADAPTER_ID;
  public readonly tier = TIER;
  public readonly runtime = RUNTIME;
  public readonly killSwitchKey = KILL_SWITCH_KEY;

  public readonly accountId: string;
  public readonly provider: string;
  public readonly projectId: string;

  private readonly governor: PollGovernor<NormalizedMetric[]>;
  private readonly serviceName: string;
  private readonly location: string;
  private readonly oauthRefreshTokenKey: string;
  private readonly oauthClientIdKey: string;
  private readonly oauthClientSecretKey: string;
  private readonly serviceAccountJsonKey: string;
  private readonly tokenUrl: string;
  private readonly monitoringBaseUrl: string;
  private readonly quotasBaseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly signServiceAccountJwt: (input: ServiceAccountJwtInput) => Promise<string>;
  private lastGood: NormalizedMetric[];
  private accessToken?: AccessTokenState | undefined;

  public constructor(config: GeminiAdapterConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.projectId = config.projectId;
    this.governor = config.governor;
    this.serviceName = config.serviceName ?? DEFAULT_SERVICE_NAME;
    this.location = config.location ?? DEFAULT_LOCATION;
    this.oauthRefreshTokenKey =
      config.oauthRefreshTokenKey ?? `gemini:${config.accountId}:oauth_refresh_token`;
    this.oauthClientIdKey =
      config.oauthClientIdKey ?? `gemini:${config.accountId}:oauth_client_id`;
    this.oauthClientSecretKey =
      config.oauthClientSecretKey ?? `gemini:${config.accountId}:oauth_client_secret`;
    this.serviceAccountJsonKey =
      config.serviceAccountJsonKey ?? `gemini:${config.accountId}:service_account_json`;
    this.tokenUrl = config.tokenUrl ?? DEFAULT_TOKEN_URL;
    this.monitoringBaseUrl =
      config.monitoringBaseUrl ?? 'https://monitoring.googleapis.com/v3';
    this.quotasBaseUrl = config.quotasBaseUrl ?? 'https://cloudquotas.googleapis.com/v1';
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.signServiceAccountJwt = config.signServiceAccountJwt ?? signJwtWithServiceAccount;
    this.lastGood = config.initialLastGood ? [...config.initialLastGood] : [];
  }

  public async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey)) {
      ctx.logger.warn('gemini adapter kill switch enabled', {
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
      ctx.logger.info('gemini poll suppressed by governor', {
        adapterId: this.id,
        reason: decision.reason,
      });
      return this.markStale(this.lastGood);
    }

    const token = await this.resolveAccessToken(ctx, false);
    if (token === undefined) {
      this.governor.recordFailure(this.accountId);
      this.logReauthRequired(ctx, 'refresh_failed');
      return this.markStale(this.lastGood);
    }

    const raw = await this.fetchGoogleUsage(ctx, token, false);
    if (raw.kind === 'success') {
      const metrics = this.parse(raw.raw, ctx);
      this.governor.recordResult(this.accountId, metrics);
      return metrics;
    }

    if (raw.kind === 'expired') {
      const refreshedToken = await this.resolveAccessToken(ctx, true);
      if (refreshedToken === undefined) {
        this.governor.recordFailure(this.accountId);
        this.logReauthRequired(ctx, 'refresh_failed');
        return this.markStale(this.lastGood);
      }

      const retry = await this.fetchGoogleUsage(ctx, refreshedToken, true);
      if (retry.kind === 'success') {
        const metrics = this.parse(retry.raw, ctx);
        this.governor.recordResult(this.accountId, metrics);
        return metrics;
      }
      return this.handleGoogleFailure(ctx, retry);
    }

    return this.handleGoogleFailure(ctx, raw);
  }

  public parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[] {
    if (!isRawUsage(raw)) {
      return this.handleDrift(raw, new Error('unexpected raw usage shape'), ctx);
    }

    const monitoring: GoogleMonitoringTimeSeriesList[] = [];
    for (const entry of raw.monitoring) {
      const parsed = MonitoringListSchema.safeParse(entry);
      if (!parsed.success) {
        return this.handleDrift(raw, parsed.error, ctx);
      }
      monitoring.push(parsed.data);
    }

    let quotas: GoogleQuotaInfoList | undefined;
    if (raw.quotas !== undefined) {
      const parsedQuotas = QuotaInfoListSchema.safeParse(raw.quotas);
      if (!parsedQuotas.success) {
        return this.handleDrift(raw, parsedQuotas.error, ctx);
      }
      quotas = parsedQuotas.data;
    }

    const metrics = this.metricsFromGooglePayloads(monitoring, quotas);
    if (metrics.length === 0) {
      return this.degradeLastGood();
    }

    this.lastGood = metrics;
    return metrics;
  }

  private async resolveAccessToken(
    ctx: AdapterContext,
    forceRefresh: boolean,
  ): Promise<string | undefined> {
    if (!forceRefresh && this.accessToken !== undefined && this.accessToken.expiresAtMs > this.now() + 60_000) {
      return this.accessToken.token;
    }

    const oauthToken = await this.refreshOAuthToken(ctx);
    if (oauthToken !== undefined) {
      return oauthToken;
    }

    return this.refreshServiceAccountToken(ctx);
  }

  private async refreshOAuthToken(ctx: AdapterContext): Promise<string | undefined> {
    const refreshToken = await ctx.credentials.get(this.oauthRefreshTokenKey);
    const clientId = await ctx.credentials.get(this.oauthClientIdKey);
    const clientSecret = await ctx.credentials.get(this.oauthClientSecretKey);
    if (!refreshToken || !clientId || !clientSecret) {
      return undefined;
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }).toString();

    return this.fetchToken(ctx, body, 'oauth_refresh');
  }

  private async refreshServiceAccountToken(ctx: AdapterContext): Promise<string | undefined> {
    const rawServiceAccount = await ctx.credentials.get(this.serviceAccountJsonKey);
    if (!rawServiceAccount) {
      return undefined;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawServiceAccount);
    } catch (error: unknown) {
      ctx.logger.warn('gemini re-auth required', {
        adapterId: this.id,
        reason: 'service_account_invalid_json',
        error: errorMessage(error),
      });
      return undefined;
    }

    const serviceAccount = ServiceAccountSchema.safeParse(parsedJson);
    if (!serviceAccount.success) {
      ctx.logger.warn('gemini re-auth required', {
        adapterId: this.id,
        reason: 'service_account_invalid_shape',
      });
      return undefined;
    }

    const tokenUri = serviceAccount.data.token_uri ?? this.tokenUrl;
    let assertion: string;
    try {
      assertion = await this.signServiceAccountJwt({
        clientEmail: serviceAccount.data.client_email,
        privateKey: serviceAccount.data.private_key,
        tokenUri,
        scope: GOOGLE_CLOUD_SCOPE,
        nowSeconds: Math.floor(this.now() / 1_000),
      });
    } catch (error: unknown) {
      ctx.logger.warn('gemini re-auth required', {
        adapterId: this.id,
        reason: 'service_account_sign_failed',
        error: errorMessage(error),
      });
      return undefined;
    }

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString();

    return this.fetchToken(ctx, body, 'service_account');
  }

  private async fetchToken(
    ctx: AdapterContext,
    body: string,
    credentialKind: 'oauth_refresh' | 'service_account',
  ): Promise<string | undefined> {
    try {
      const response = await this.fetchImpl(this.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!response.ok) {
        ctx.logger.warn('gemini token refresh failed', {
          adapterId: this.id,
          status: response.status,
          credentialKind,
        });
        return undefined;
      }

      const parsed = TokenResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        ctx.logger.warn('gemini token refresh failed', {
          adapterId: this.id,
          reason: 'token_response_drift',
          credentialKind,
        });
        return undefined;
      }

      const expiresInSeconds = parsed.data.expires_in ?? 3600;
      this.accessToken = {
        token: parsed.data.access_token,
        expiresAtMs: this.now() + expiresInSeconds * 1_000,
      };
      return parsed.data.access_token;
    } catch (error: unknown) {
      ctx.logger.warn('gemini token refresh threw', {
        adapterId: this.id,
        error: errorMessage(error),
        credentialKind,
      });
      return undefined;
    }
  }

  private async fetchGoogleUsage(
    ctx: AdapterContext,
    accessToken: string,
    afterRefreshRetry: boolean,
  ): Promise<GoogleUsageResult> {
    const headers = { authorization: `Bearer ${accessToken}` };
    const monitoring: GoogleMonitoringTimeSeriesList[] = [];

    for (const metricType of [RATE_METRIC_TYPE, ALLOCATION_METRIC_TYPE]) {
      const response = await this.getGoogleJson(ctx, this.monitoringUrl(metricType), headers);
      if (response.kind !== 'success') {
        if (response.kind === 'expired' && !afterRefreshRetry) {
          return response;
        }
        return response;
      }
      monitoring.push(response.body as GoogleMonitoringTimeSeriesList);
    }

    const quotas = await this.getGoogleJson(ctx, this.quotasUrl(), headers);
    if (quotas.kind !== 'success') {
      if (quotas.kind === 'expired' && !afterRefreshRetry) {
        return quotas;
      }
      if (quotas.kind === 'rate_limited' || quotas.kind === 'failed') {
        return quotas;
      }
    }

    return {
      kind: 'success',
      raw: { monitoring, quotas: quotas.kind === 'success' ? quotas.body : undefined },
    };
  }

  private async getGoogleJson(
    ctx: AdapterContext,
    url: string,
    headers: Record<string, string>,
  ): Promise<GoogleJsonResult> {
    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(url, { headers });
    } catch (error: unknown) {
      ctx.logger.warn('gemini google api poll threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return { kind: 'failed' };
    }

    if (response.status === 401 || response.status === 403) {
      return { kind: 'expired' };
    }

    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        retryAfter: response.headers.get('retry-after') ?? undefined,
      };
    }

    if (!response.ok) {
      ctx.logger.warn('gemini google api poll non-ok', {
        adapterId: this.id,
        status: response.status,
      });
      return { kind: 'failed' };
    }

    try {
      return { kind: 'success', body: await response.json() };
    } catch (error: unknown) {
      ctx.logger.warn('gemini google api response parse threw', {
        adapterId: this.id,
        error: errorMessage(error),
      });
      return { kind: 'failed' };
    }
  }

  private handleGoogleFailure(ctx: AdapterContext, result: Exclude<GoogleUsageResult, GoogleSuccessResult>): NormalizedMetric[] {
    if (result.kind === 'rate_limited') {
      this.governor.recordFailure(this.accountId, { retryAfter: result.retryAfter });
      ctx.logger.warn('gemini rate limited (429)', {
        adapterId: this.id,
        retryAfter: result.retryAfter,
      });
      return this.markStale(this.lastGood);
    }

    if (result.kind === 'expired') {
      this.governor.recordFailure(this.accountId);
      this.logReauthRequired(ctx, 'token_expired');
      return this.markStale(this.lastGood);
    }

    this.governor.recordFailure(this.accountId);
    return this.markStale(this.lastGood);
  }

  private metricsFromGooglePayloads(
    monitoring: readonly GoogleMonitoringTimeSeriesList[],
    quotas: GoogleQuotaInfoList | undefined,
  ): NormalizedMetric[] {
    const quotaLimits = buildQuotaLimitIndex(quotas);
    const usages = monitoring.flatMap((payload) => readMonitoringUsages(payload));
    const byKind = new Map<GeminiQuotaKind, ClassifiedUsage>();
    for (const usage of usages) {
      const classified = classifyUsage(usage);
      if (classified !== undefined && !byKind.has(classified.kind)) {
        byKind.set(classified.kind, classified);
      }
    }

    const metrics: NormalizedMetric[] = [];
    for (const kind of ['rpm', 'tpm', 'rpd'] as const) {
      const usage = byKind.get(kind);
      if (usage === undefined) {
        continue;
      }
      const quotaLimit = findQuotaLimit(quotaLimits, kind, usage.quotaMetric);
      const remaining = quotaLimit !== undefined ? Math.max(0, quotaLimit - usage.amount) : usage.amount;
      metrics.push(
        this.buildMetric({
          metricType: kind === 'tpm' ? 'tokens' : 'requests',
          unit: kind === 'tpm' ? 'tokens' : 'requests',
          value: remaining,
          lastCheckedAt: new Date(this.now()).toISOString(),
          confidence: quotaLimit !== undefined && kind !== 'rpd' ? 'high' : 'medium',
        }),
      );
    }
    return metrics;
  }

  private buildMetric(input: {
    metricType: NormalizedMetric['metricType'];
    unit: string;
    value: number;
    lastCheckedAt: string;
    confidence: NormalizedMetric['confidence'];
  }): NormalizedMetric {
    return NormalizedMetric.parse({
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
    });
  }

  private handleDrift(
    raw: unknown,
    error: unknown,
    ctx?: AdapterContext,
  ): NormalizedMetric[] {
    const recovered = this.markStale(this.lastGood);
    this.lastGood = recovered;

    ctx?.logger.warn('gemini adapter parse drift detected', {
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

  private monitoringUrl(metricType: string): string {
    const url = new URL(`${this.monitoringBaseUrl}/projects/${this.projectId}/timeSeries`);
    url.searchParams.set(
      'filter',
      `metric.type = "${metricType}" AND resource.labels.service = "${this.serviceName}"`,
    );
    url.searchParams.set('interval.endTime', new Date(this.now()).toISOString());
    url.searchParams.set(
      'interval.startTime',
      new Date(this.now() - 86_400_000).toISOString(),
    );
    url.searchParams.set('view', 'FULL');
    return url.toString();
  }

  private quotasUrl(): string {
    return `${this.quotasBaseUrl}/projects/${this.projectId}/locations/${this.location}/services/${this.serviceName}/quotaInfos`;
  }

  private logReauthRequired(
    ctx: AdapterContext,
    reason: 'refresh_failed' | 'token_expired',
  ): void {
    ctx.logger.warn('gemini re-auth required', {
      adapterId: this.id,
      reason,
    });
  }
}

interface GoogleSuccessResult {
  readonly kind: 'success';
  readonly raw: GeminiRawUsage;
}

type GoogleJsonResult =
  | { readonly kind: 'success'; readonly body: unknown }
  | { readonly kind: 'expired' }
  | { readonly kind: 'rate_limited'; readonly retryAfter?: string | undefined }
  | { readonly kind: 'failed' };

type GoogleUsageResult =
  | GoogleSuccessResult
  | { readonly kind: 'expired' }
  | { readonly kind: 'rate_limited'; readonly retryAfter?: string | undefined }
  | { readonly kind: 'failed' };

export function createGeminiAdapter(config: GeminiAdapterConfig): GeminiAdapter {
  return new GeminiAdapter(config);
}

function isRawUsage(raw: unknown): raw is GeminiRawUsage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  return 'monitoring' in raw;
}

function readMonitoringUsages(payload: GoogleMonitoringTimeSeriesList): GoogleMetricUsage[] {
  const usages: GoogleMetricUsage[] = [];
  for (const series of payload.timeSeries ?? []) {
    const quotaMetric =
      series.metric.labels?.quota_metric ??
      series.metric.labels?.quota_metric_name ??
      series.metric.labels?.metric ??
      series.metric.type;
    const firstPoint = series.points?.[0];
    if (firstPoint === undefined) {
      continue;
    }
    const amount = numberFromMonitoringValue(firstPoint.value);
    if (amount !== undefined) {
      usages.push({ quotaMetric, amount });
    }
  }
  return usages;
}

function numberFromMonitoringValue(value: z.infer<typeof MonitoringPointValueSchema>): number | undefined {
  if (value.doubleValue !== undefined) {
    return value.doubleValue;
  }
  if (value.int64Value !== undefined) {
    const parsed = Number(value.int64Value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function classifyUsage(usage: GoogleMetricUsage): ClassifiedUsage | undefined {
  const key = usage.quotaMetric.toLowerCase();
  if (key.includes('token') && (key.includes('minute') || key.includes('per_minute') || key.includes('tpm'))) {
    return { ...usage, kind: 'tpm' };
  }
  if (key.includes('request') && (key.includes('day') || key.includes('per_day') || key.includes('rpd'))) {
    return { ...usage, kind: 'rpd' };
  }
  if (key.includes('request') && (key.includes('minute') || key.includes('per_minute') || key.includes('rpm'))) {
    return { ...usage, kind: 'rpm' };
  }
  return undefined;
}

function buildQuotaLimitIndex(quotas: GoogleQuotaInfoList | undefined): Map<GeminiQuotaKind, number> {
  const index = new Map<GeminiQuotaKind, number>();
  for (const quota of quotas?.quotaInfos ?? []) {
    const limit = quota.quotaValue === undefined ? undefined : Number(quota.quotaValue);
    if (limit === undefined || !Number.isFinite(limit) || limit < 0) {
      continue;
    }
    const text = `${quota.metric ?? ''} ${quota.quotaDisplayName ?? ''} ${quota.quotaId ?? ''}`.toLowerCase();
    const kind = classifyQuotaText(text);
    if (kind !== undefined && !index.has(kind)) {
      index.set(kind, limit);
    }
  }
  return index;
}

function classifyQuotaText(text: string): GeminiQuotaKind | undefined {
  if (text.includes('token') && (text.includes('minute') || text.includes('per_minute') || text.includes('tpm'))) {
    return 'tpm';
  }
  if (text.includes('request') && (text.includes('day') || text.includes('per_day') || text.includes('rpd'))) {
    return 'rpd';
  }
  if (text.includes('request') && (text.includes('minute') || text.includes('per_minute') || text.includes('rpm'))) {
    return 'rpm';
  }
  return undefined;
}

function findQuotaLimit(
  quotaLimits: Map<GeminiQuotaKind, number>,
  kind: GeminiQuotaKind,
  quotaMetric: string,
): number | undefined {
  const direct = quotaLimits.get(kind);
  if (direct !== undefined) {
    return direct;
  }
  const classified = classifyQuotaText(quotaMetric.toLowerCase());
  return classified === undefined ? undefined : quotaLimits.get(classified);
}

async function signJwtWithServiceAccount(input: ServiceAccountJwtInput): Promise<string> {
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: input.clientEmail,
    scope: input.scope,
    aud: input.tokenUri,
    exp: input.nowSeconds + 3600,
    iat: input.nowSeconds,
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(input.privateKey);
  return `${signingInput}.${base64Url(signature)}`;
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

const defaultFetch: FetchLike = async (url, init) => {
  return fetch(url, init);
};
