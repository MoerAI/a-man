import { describe, expect, it, vi } from 'vitest';
import {
  DELIVERY_ID_HEADER,
  DEVICE_ID_HEADER,
  SIGNATURE_HEADER,
} from 'hmac/contract';
import type { NormalizedMetric, PushBatch } from 'shared-schema';

import { type PushFetch, pushBatch } from './push';

function metric(overrides: Partial<NormalizedMetric> = {}): NormalizedMetric {
  return {
    provider: 'claude',
    accountId: 'acct-1',
    metricType: 'utilization_pct',
    tier: 'undocumented',
    unit: 'percent',
    value: 42,
    lastCheckedAt: '2026-06-05T22:00:00Z',
    isStale: false,
    source: 'extension',
    confidence: 'high',
    ...overrides,
  } as NormalizedMetric;
}

function batch(overrides: Partial<PushBatch> = {}): PushBatch {
  return {
    tenantId: 'tenant-1',
    accountId: 'acct-1',
    provider: 'claude',
    deviceId: 'device-1',
    metrics: [metric()],
    ...overrides,
  } as PushBatch;
}

describe('pushBatch', () => {
  it('signs the body and POSTs canonical X-Ingest-* headers to the ingestion API', async () => {
    let captured: { url: string; init: Parameters<PushFetch>[1] } | undefined;
    const fetchImpl: PushFetch = async (url, init) => {
      captured = { url, init };
      return { ok: true, status: 200 };
    };

    const result = await pushBatch(batch(), {
      ingestUrl: 'https://ingest.example.com/v1/usage',
      hmacSecret: 'device-1-secret',
      deviceId: 'device-1',
      fetchImpl,
      now: () => 1_700_000_000_000,
      deliveryId: '22222222-2222-4222-8222-222222222222',
    });

    expect(result).toEqual({ ok: true, status: 200, blocked: false });
    expect(captured?.url).toBe('https://ingest.example.com/v1/usage');
    expect(captured?.init.method).toBe('POST');
    expect(captured?.init.headers[DEVICE_ID_HEADER]).toBe('device-1');
    expect(captured?.init.headers[SIGNATURE_HEADER]).toMatch(/^t=1700000000,v1=[a-f0-9]{64}$/);
    expect(captured?.init.headers[DELIVERY_ID_HEADER]).toBe('22222222-2222-4222-8222-222222222222');
    expect(captured?.init.headers['content-type']).toBe('application/json');
    // The signed body is the exact JSON of the validated batch.
    expect(JSON.parse(captured?.init.body ?? '')).toMatchObject({ tenantId: 'tenant-1' });
  });

  it('blocks (never transmits) a batch carrying secret-shaped bytes', async () => {
    const fetchImpl = vi.fn<Parameters<PushFetch>, ReturnType<PushFetch>>(async () => ({
      ok: true,
      status: 200,
    }));

    // A leaked session token smuggled into a string field must be caught by the
    // secret-guard egress gate before signing/transmission.
    const leaky = batch({ accountId: 'sk-ant-leakedtoken000000' });

    const result = await pushBatch(leaky, {
      ingestUrl: 'https://ingest.example.com/v1/usage',
      hmacSecret: 'device-1-secret',
      deviceId: 'device-1',
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain('sk-ant-');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('blocks an invalid batch (no metrics) without calling fetch', async () => {
    const fetchImpl = vi.fn<Parameters<PushFetch>, ReturnType<PushFetch>>(async () => ({
      ok: true,
      status: 200,
    }));

    const result = await pushBatch(batch({ metrics: [] }), {
      ingestUrl: 'https://ingest.example.com/v1/usage',
      hmacSecret: 'device-1-secret',
      deviceId: 'device-1',
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.reason).toBe('invalid_payload');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a non-ok ingestion response without throwing', async () => {
    const fetchImpl: PushFetch = async () => ({ ok: false, status: 401 });

    const result = await pushBatch(batch(), {
      ingestUrl: 'https://ingest.example.com/v1/usage',
      hmacSecret: 'device-1-secret',
      deviceId: 'device-1',
      fetchImpl,
    });

    expect(result).toEqual({ ok: false, status: 401, blocked: false });
  });
});
