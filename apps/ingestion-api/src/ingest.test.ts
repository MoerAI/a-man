import { randomUUID } from 'node:crypto';

import { createMemoryTenantStore, type TenantScopedStore, withTenant } from 'db';
import { sign } from 'hmac';
import { describe, expect, it } from 'vitest';

import { handleIngest, type IngestDependencies } from './ingest';
import { createDbReplayRecorder } from './replay';

const NOW_MS = Date.parse('2026-06-05T12:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW_MS / 1000);
const SECRET = 'tenant-a-device-secret';

function metric(overrides: Record<string, unknown> = {}) {
  return {
    accountId: 'acct_a',
    provider: 'openai',
    metricType: 'tokens',
    tier: 'official',
    unit: 'tokens',
    value: 42,
    lastCheckedAt: '2026-06-05T11:59:00.000Z',
    isStale: false,
    source: 'server',
    confidence: 'high',
    ...overrides,
  };
}

function batch(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'forged_tenant_payload_is_ignored',
    accountId: 'acct_a',
    provider: 'openai',
    deviceId: 'device_a',
    metrics: [metric()],
    ...overrides,
  };
}

async function seedStore() {
  const store = createMemoryTenantStore();
  const tenantA = withTenant(store, 'tenant_a', () => new Date(NOW_MS));
  const tenantB = withTenant(store, 'tenant_b', () => new Date(NOW_MS));

  await tenantA.tenants.upsert({ tenantId: 'tenant_a', label: 'Tenant A' });
  await tenantA.accounts.upsert({ accountId: 'acct_a', provider: 'openai', label: 'OpenAI A', tier: 'official' });
  await tenantA.devices.upsert({ deviceId: 'device_a', encryptedHmacSecretRef: 'secret-ref-a', label: 'Device A' });
  await tenantB.tenants.upsert({ tenantId: 'tenant_b', label: 'Tenant B' });
  await tenantB.accounts.upsert({ accountId: 'acct_b', provider: 'openai', label: 'OpenAI B', tier: 'official' });
  await tenantB.devices.upsert({ deviceId: 'device_b', encryptedHmacSecretRef: 'secret-ref-b', label: 'Device B' });

  return store;
}

function deps(store: TenantScopedStore): IngestDependencies {
  return {
    store,
    now: () => NOW_MS,
    resolveHmacSecret: async (secretRef) => (secretRef === 'secret-ref-a' ? SECRET : null),
    recordDelivery: createDbReplayRecorder(store),
  };
}

function signedRequest(body: unknown, options: { deliveryId?: string; timestamp?: number; secret?: string } = {}) {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = sign(rawBody, options.secret ?? SECRET, {
    deviceId: 'device_a',
    deliveryId: options.deliveryId ?? randomUUID(),
    timestamp: options.timestamp ?? NOW_SECONDS,
  });

  return { rawBody, headers };
}

describe('handleIngest', () => {
  it('accepts a signed raw body and writes latest tenant-scoped snapshots using the DB device tenant', async () => {
    const store = await seedStore();
    const request = signedRequest(batch({ tenantId: 'tenant_b' }));

    const response = await handleIngest(request, deps(store));

    expect(response).toEqual({ status: 200, body: { ok: true, written: 1 } });
    expect(store.snapshots).toHaveLength(1);
    expect(store.snapshots[0]).toMatchObject({
      tenantId: 'tenant_a',
      accountId: 'acct_a',
      provider: 'openai',
      metricType: 'tokens',
      value: '42',
    });
    expect(store.snapshots.some((snapshot) => snapshot.tenantId === 'tenant_b')).toBe(false);
  });

  it('returns 409 for a reused delivery nonce and does not write a second snapshot', async () => {
    const store = await seedStore();
    const deliveryId = randomUUID();
    const request = signedRequest(batch(), { deliveryId });

    expect(await handleIngest(request, deps(store))).toMatchObject({ status: 200 });
    expect(await handleIngest(request, deps(store))).toEqual({
      status: 409,
      body: { error: 'replay_detected' },
    });
    expect(store.snapshots).toHaveLength(1);
  });

  it('returns 401 for stale timestamps, invalid signatures, and unknown devices before parsing JSON', async () => {
    const store = await seedStore();
    const stale = signedRequest(batch(), { timestamp: NOW_SECONDS - 301 });
    const invalidSignature = signedRequest('{not json', { secret: 'wrong-secret' });

    expect(await handleIngest(stale, deps(store))).toEqual({ status: 401, body: { error: 'unauthorized' } });
    expect(await handleIngest(invalidSignature, deps(store))).toEqual({ status: 401, body: { error: 'unauthorized' } });
    expect(await handleIngest({ rawBody: stale.rawBody, headers: { ...stale.headers, 'X-Ingest-Device-Id': 'missing' } }, deps(store))).toEqual({
      status: 401,
      body: { error: 'unauthorized' },
    });
    expect(store.snapshots).toHaveLength(0);
  });

  it('returns 400 for malformed JSON and shared-schema validation failures after HMAC passes', async () => {
    const store = await seedStore();
    const malformed = signedRequest('{not json');
    const invalidSchema = signedRequest(batch({ metrics: [{ ...metric(), confidence: 0 }] }));

    expect(await handleIngest(malformed, deps(store))).toEqual({ status: 400, body: { error: 'invalid_json' } });
    expect(await handleIngest(invalidSchema, deps(store))).toEqual({ status: 400, body: { error: 'invalid_payload' } });
    expect(store.snapshots).toHaveLength(0);
  });

  it('returns 422 for secret-shaped payloads and never persists the raw payload or snapshot', async () => {
    const store = await seedStore();
    const request = signedRequest(batch({ metrics: [{ ...metric(), provider: 'sk-ant-leaked-provider' }] }));

    expect(await handleIngest(request, deps(store))).toEqual({ status: 422, body: { error: 'secret_shape_detected' } });
    expect(store.snapshots).toHaveLength(0);
    expect(JSON.stringify(store)).not.toContain('sk-ant-leaked-provider');
  });

  it('returns 400 instead of cross-tenant writing when a signed device submits another tenant account', async () => {
    const store = await seedStore();
    const request = signedRequest(batch({ accountId: 'acct_b', metrics: [{ ...metric(), accountId: 'acct_b' }] }));

    expect(await handleIngest(request, deps(store))).toEqual({ status: 400, body: { error: 'invalid_payload' } });
    expect(store.snapshots).toHaveLength(0);
  });
});
