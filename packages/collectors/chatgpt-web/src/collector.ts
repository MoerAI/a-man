/* global fetch */
import { z } from 'zod';
import { NormalizedMetric } from 'shared-schema';

const COLLECTOR_ID = 'chatgpt-web';
const PROVIDER = 'chatgpt';
const TIER = 'undocumented';
const SOURCE = 'extension';
const CONFIDENCE = 'medium';

const DEFAULT_ENDPOINTS: readonly ChatGptUsageEndpoint[] = [
  {
    name: 'codex',
    url: 'https://chatgpt.com/backend-api/codex/usage',
  },
  {
    name: 'plus',
    url: 'https://chatgpt.com/backend-api/accounts/usage',
  },
];

export interface ChatGptWebCollectorLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface ChatGptWebCollectorDriftEvent {
  collectorId: string;
  raw: unknown;
  error: unknown;
  recoveredMetrics: NormalizedMetric[];
}

export interface ChatGptWebCollectorContext {
  logger: ChatGptWebCollectorLogger;
  emitDrift(event: ChatGptWebCollectorDriftEvent): void;
}

export interface ChatGptWebCollectorResult {
  readonly metrics: NormalizedMetric[];
  readonly isStale: boolean;
  readonly hints: {
    readonly reauth: boolean;
    readonly domFallbackAvailable: boolean;
  };
}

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
    credentials?: 'include';
    redirect?: 'manual';
    headers?: Record<string, string>;
  },
) => Promise<FetchResponseLike>;

export interface ChatGptUsageEndpoint {
  readonly name: 'codex' | 'plus';
  readonly url: string;
}

export interface ChatGptWebCollectorConfig {
  readonly accountId: string;
  readonly provider?: string;
  readonly endpoints?: readonly ChatGptUsageEndpoint[];
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly initialLastGood?: NormalizedMetric[];
}

export interface ChatGptRawEndpointPayload {
  readonly endpoint: ChatGptUsageEndpoint['name'];
  readonly body: unknown;
}

const ResetInfoSchema = z.union([z.string().datetime({ offset: true }), z.number().finite()]);

const UsageBucketSchema = z
  .object({
    used: z.number().finite().nonnegative(),
    limit: z.number().finite().positive(),
    reset_at: ResetInfoSchema.optional(),
    resetAt: ResetInfoSchema.optional(),
  })
  .strict();

const CodexUsageSchema = z.object({ codex: UsageBucketSchema }).strict();
const PlusUsageSchema = z.object({ plan: UsageBucketSchema }).strict();

const RawEndpointPayloadSchema = z
  .discriminatedUnion('endpoint', [
    z.object({ endpoint: z.literal('codex'), body: CodexUsageSchema }).strict(),
    z.object({ endpoint: z.literal('plus'), body: PlusUsageSchema }).strict(),
  ])
  .array()
  .min(1);

export class ChatGptWebCollector {
  public readonly id = COLLECTOR_ID;
  public readonly tier = TIER;
  public readonly runtime = SOURCE;

  public readonly accountId: string;
  public readonly provider: string;

  private readonly endpoints: readonly ChatGptUsageEndpoint[];
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private lastGood: NormalizedMetric[];

  public constructor(config: ChatGptWebCollectorConfig) {
    this.accountId = config.accountId;
    this.provider = config.provider ?? PROVIDER;
    this.endpoints = config.endpoints ?? DEFAULT_ENDPOINTS;
    this.fetchImpl = config.fetchImpl ?? defaultFetch;
    this.now = config.now ?? Date.now;
    this.lastGood = config.initialLastGood ? freezeMetrics([...config.initialLastGood]) : [];
  }

  public async fetchUsage(ctx: ChatGptWebCollectorContext): Promise<ChatGptWebCollectorResult> {
    const rawPayloads: ChatGptRawEndpointPayload[] = [];

    for (const endpoint of this.endpoints) {
      let response: FetchResponseLike;
      try {
        response = await this.fetchImpl(endpoint.url, {
          method: 'GET',
          credentials: 'include',
          redirect: 'manual',
          headers: { accept: 'application/json' },
        });
      } catch (error: unknown) {
        ctx.logger.warn('chatgpt web backend-api poll threw', {
          collectorId: this.id,
          endpoint: endpoint.name,
          error: errorMessage(error),
        });
        return this.staleResult({ reauth: false });
      }

      if (isSessionExpired(response)) {
        ctx.logger.warn('chatgpt web session expired during backend-api poll', {
          collectorId: this.id,
          endpoint: endpoint.name,
          reauth: true,
        });
        return this.staleResult({ reauth: true });
      }

      if (!response.ok) {
        ctx.logger.warn('chatgpt web backend-api endpoint unavailable; DOM fallback may be used', {
          collectorId: this.id,
          endpoint: endpoint.name,
          status: response.status,
          domFallbackAvailable: true,
        });
        return this.staleResult({ reauth: false });
      }

      try {
        rawPayloads.push({ endpoint: endpoint.name, body: await response.json() });
      } catch (error: unknown) {
        ctx.logger.warn('chatgpt web backend-api JSON parse threw', {
          collectorId: this.id,
          endpoint: endpoint.name,
          error: errorMessage(error),
        });
        return this.staleResult({ reauth: false });
      }
    }

    return this.parse(rawPayloads, ctx);
  }

  public parse(raw: unknown, ctx?: ChatGptWebCollectorContext): ChatGptWebCollectorResult {
    const parsed = RawEndpointPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      return this.handleDrift(raw, parsed.error, ctx);
    }

    const metrics = parsed.data.map((payload) => this.metricFromPayload(payload));
    this.lastGood = freezeMetrics(metrics);

    return Object.freeze({
      metrics: this.lastGood,
      isStale: false,
      hints: hints({ reauth: false }),
    });
  }

  private metricFromPayload(payload: z.infer<typeof RawEndpointPayloadSchema>[number]): NormalizedMetric {
    const bucket = payload.endpoint === 'codex' ? payload.body.codex : payload.body.plan;
    const value = roundMetricValue(Math.min(100, (bucket.used / bucket.limit) * 100));
    const resetAt = readResetAt(bucket);
    return Object.freeze(
      NormalizedMetric.parse({
        provider: this.provider,
        accountId: this.accountId,
        metricType: 'utilization_pct',
        tier: this.tier,
        unit: 'percent',
        value,
        lastCheckedAt: new Date(this.now()).toISOString(),
        isStale: false,
        source: this.runtime,
        confidence: CONFIDENCE,
        ...(resetAt !== undefined ? { resetAt } : {}),
      }),
    ) as NormalizedMetric;
  }

  private handleDrift(
    raw: unknown,
    error: unknown,
    ctx?: ChatGptWebCollectorContext,
  ): ChatGptWebCollectorResult {
    const recoveredMetrics = this.markStaleLowConfidence(this.lastGood);
    this.lastGood = recoveredMetrics;

    ctx?.logger.warn('chatgpt web parse drift detected; DOM fallback may be used', {
      collectorId: this.id,
      domFallbackAvailable: true,
    });
    ctx?.emitDrift({
      collectorId: this.id,
      raw,
      error,
      recoveredMetrics,
    });

    return Object.freeze({
      metrics: recoveredMetrics,
      isStale: true,
      hints: hints({ reauth: false }),
    });
  }

  private staleResult(options: { reauth: boolean }): ChatGptWebCollectorResult {
    return Object.freeze({
      metrics: this.markStaleLowConfidence(this.lastGood),
      isStale: true,
      hints: hints({ reauth: options.reauth }),
    });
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

export function createChatGptWebCollector(
  config: ChatGptWebCollectorConfig,
): ChatGptWebCollector {
  return new ChatGptWebCollector(config);
}

function isSessionExpired(response: FetchResponseLike): boolean {
  if (response.status === 401 || response.status === 403) {
    return true;
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    return location === null || /\/auth\/login|\/login|\/auth/i.test(location);
  }
  return false;
}

function readResetAt(bucket: z.infer<typeof UsageBucketSchema>): string | undefined {
  const rawResetAt = bucket.reset_at ?? bucket.resetAt;
  if (rawResetAt === undefined) {
    return undefined;
  }
  if (typeof rawResetAt === 'number') {
    return new Date(rawResetAt).toISOString();
  }
  return rawResetAt;
}

function hints(options: { reauth: boolean }): ChatGptWebCollectorResult['hints'] {
  return Object.freeze({
    reauth: options.reauth,
    domFallbackAvailable: true,
  });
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
