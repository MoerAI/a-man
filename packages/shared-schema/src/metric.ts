import { z } from 'zod';

const IsoDateTime = z.string().datetime({ offset: true });
const Provider = z.string().min(1);
const AccountId = z.string().min(1);
const Provenance = z
  .object({
    provider: Provider,
    accountId: AccountId,
  })
  .strict();
const Tier = z.enum(['official', 'undocumented', 'disallowed']);
const Source = z.enum(['extension', 'server', 'cli']);
const Confidence = z.enum(['high', 'medium', 'low'], {
  invalid_type_error: 'confidence must be one of: high, medium, low',
});

const MetricBase = Provenance.extend({
  value: z.number().finite().nonnegative(),
  resetAt: IsoDateTime.optional(),
  lastCheckedAt: IsoDateTime,
  isStale: z.boolean(),
  source: Source,
  confidence: Confidence,
}).strict();

const TokensMetric = MetricBase.extend({
  metricType: z.literal('tokens'),
  tier: Tier,
  unit: z.literal('tokens'),
}).strict();

const RequestsMetric = MetricBase.extend({
  metricType: z.literal('requests'),
  tier: Tier,
  unit: z.literal('requests'),
}).strict();

const BalanceUsdMetric = MetricBase.extend({
  metricType: z.literal('balance_usd'),
  tier: Tier,
  unit: z.literal('usd'),
}).strict();

const UtilizationPctMetric = MetricBase.extend({
  metricType: z.literal('utilization_pct'),
  tier: Tier,
  unit: z.literal('percent'),
}).strict();

export const NormalizedMetric = z.discriminatedUnion('metricType', [
  TokensMetric,
  RequestsMetric,
  BalanceUsdMetric,
  UtilizationPctMetric,
]);

// eslint-disable-next-line no-redeclare
export type NormalizedMetric = z.infer<typeof NormalizedMetric>;

export const PushBatch = z
  .object({
    tenantId: z.string().min(1),
    accountId: AccountId,
    provider: Provider,
    deviceId: z.string().min(1),
    metrics: z.array(NormalizedMetric).min(1),
  })
  .strict();

// eslint-disable-next-line no-redeclare
export type PushBatch = z.infer<typeof PushBatch>;
