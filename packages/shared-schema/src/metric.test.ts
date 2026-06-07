import { describe, expect, it } from 'vitest';

import { NormalizedMetric, PushBatch } from './metric';

const baseMetric = {
  provider: 'generic-provider',
  accountId: 'account_456',
  value: 42,
  resetAt: '2026-06-06T00:00:00.000Z',
  lastCheckedAt: '2026-06-05T10:00:00.000Z',
  isStale: false,
  source: 'extension',
  confidence: 'high',
} as const;

describe('NormalizedMetric', () => {
  it('parses all valid canonical metric types', () => {
    expect(
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'tokens',
        tier: 'official',
        unit: 'tokens',
      }),
    ).toMatchObject({ metricType: 'tokens', tier: 'official', unit: 'tokens' });

    expect(
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'requests',
        tier: 'undocumented',
        unit: 'requests',
      }),
    ).toMatchObject({
      metricType: 'requests',
      tier: 'undocumented',
      unit: 'requests',
    });

    expect(
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'balance_usd',
        tier: 'official',
        unit: 'usd',
      }),
    ).toMatchObject({ metricType: 'balance_usd', tier: 'official', unit: 'usd' });

    expect(
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'utilization_pct',
        tier: 'disallowed',
        unit: 'percent',
      }),
    ).toMatchObject({
      metricType: 'utilization_pct',
      tier: 'disallowed',
      unit: 'percent',
    });
  });

  it('rejects balance_usd with a non-USD unit', () => {
    expect(() =>
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'balance_usd',
        tier: 'official',
        unit: 'tokens',
      }),
    ).toThrow();
  });

  it('rejects missing lastCheckedAt', () => {
    const metricWithoutLastCheckedAt: Record<string, unknown> = {
      ...baseMetric,
      metricType: 'tokens',
      tier: 'official',
      unit: 'tokens',
    };
    delete metricWithoutLastCheckedAt.lastCheckedAt;

    expect(() => NormalizedMetric.parse(metricWithoutLastCheckedAt)).toThrow();
  });

  it('rejects invalid tiers', () => {
    expect(() =>
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'tokens',
        tier: 'legacy-tier',
        unit: 'tokens',
      }),
    ).toThrow();
  });

  it('rejects invalid confidence values', () => {
    expect(() =>
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'tokens',
        tier: 'official',
        unit: 'tokens',
        confidence: 'unknown',
      }),
    ).toThrow();
  });

  it('accepts canonical string confidence values', () => {
    for (const confidence of ['high', 'medium', 'low'] as const) {
      expect(
        NormalizedMetric.parse({
          ...baseMetric,
          metricType: 'tokens',
          tier: 'official',
          unit: 'tokens',
          confidence,
        }),
      ).toMatchObject({ confidence });
    }
  });

  it('rejects numeric confidence values', () => {
    for (const confidence of [0, 1, 2]) {
      expect(() =>
        NormalizedMetric.parse({
          ...baseMetric,
          metricType: 'tokens',
          tier: 'official',
          unit: 'tokens',
          confidence,
        }),
      ).toThrow();
    }
  });

  it('rejects fields outside the canonical envelope', () => {
    expect(() =>
      NormalizedMetric.parse({
        ...baseMetric,
        metricType: 'tokens',
        tier: 'official',
        unit: 'tokens',
        unexpectedField: 'extra-value',
      }),
    ).toThrow();
  });
});

describe('PushBatch', () => {
  it('validates tenant and device provenance with non-empty canonical metrics', () => {
    const parsed = PushBatch.parse({
      tenantId: 'tenant_123',
      accountId: 'account_456',
      provider: 'generic-provider',
      deviceId: 'device_789',
      metrics: [
        {
          ...baseMetric,
          metricType: 'tokens',
          tier: 'official',
          unit: 'tokens',
        },
        {
          ...baseMetric,
          metricType: 'requests',
          tier: 'undocumented',
          unit: 'requests',
          confidence: 'medium',
        },
      ],
    });

    expect(parsed.tenantId).toBe('tenant_123');
    expect(parsed.accountId).toBe('account_456');
    expect(parsed.provider).toBe('generic-provider');
    expect(parsed.deviceId).toBe('device_789');
    expect(parsed.metrics).toHaveLength(2);
  });

  it('rejects batches missing tenant, provider, or device provenance', () => {
    expect(() =>
      PushBatch.parse({
        accountId: 'account_456',
        metrics: [
          {
            ...baseMetric,
            metricType: 'tokens',
            tier: 'official',
            unit: 'tokens',
          },
        ],
      }),
    ).toThrow();
  });

  it('rejects empty metric batches', () => {
    expect(() =>
      PushBatch.parse({
        tenantId: 'tenant_123',
        accountId: 'account_456',
        provider: 'generic-provider',
        deviceId: 'device_789',
        metrics: [],
      }),
    ).toThrow();
  });
});
