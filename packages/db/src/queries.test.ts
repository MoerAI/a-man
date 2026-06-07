import { describe, expect, it } from 'vitest';

import { task6MigrationSql } from './migrations';
import { createMemoryTenantStore, withTenant } from './queries';

const at = (iso: string) => new Date(iso);

describe('tenant-scoped db query helpers', () => {
  it('keeps account reads and writes scoped to the tenant repository', async () => {
    const store = createMemoryTenantStore();
    const tenantA = withTenant(store, 'tenant-a');
    const tenantB = withTenant(store, 'tenant-b');

    await tenantA.tenants.upsert({ tenantId: 'tenant-a', label: 'Tenant A' });
    await tenantB.tenants.upsert({ tenantId: 'tenant-b', label: 'Tenant B' });

    await tenantA.accounts.upsert({
      accountId: 'acct-a',
      provider: 'anthropic',
      label: 'A Claude',
      tier: 'official',
    });
    await tenantB.accounts.upsert({
      accountId: 'acct-b',
      provider: 'openai',
      label: 'B ChatGPT',
      tier: 'undocumented',
    });

    await expect(tenantA.accounts.list()).resolves.toEqual([
      expect.objectContaining({ accountId: 'acct-a', tenantId: 'tenant-a' }),
    ]);
    await expect(tenantA.accounts.get('acct-b')).resolves.toBeNull();

    await tenantA.accounts.update('acct-b', { label: 'leak attempt' });
    await expect(tenantB.accounts.get('acct-b')).resolves.toEqual(
      expect.objectContaining({ label: 'B ChatGPT', tenantId: 'tenant-b' }),
    );
  });

  it('scopes devices, encrypted credentials, and usage snapshots through tenant-owned accounts', async () => {
    const store = createMemoryTenantStore();
    const tenantA = withTenant(store, 'tenant-a');
    const tenantB = withTenant(store, 'tenant-b');

    await tenantA.accounts.upsert({ accountId: 'acct-a', provider: 'anthropic', label: 'A', tier: 'official' });
    await tenantB.accounts.upsert({ accountId: 'acct-b', provider: 'anthropic', label: 'B', tier: 'official' });
    await tenantA.devices.upsert({ deviceId: 'device-a', encryptedHmacSecretRef: 'vault:hmac:a', label: 'CLI A' });
    await tenantB.devices.upsert({ deviceId: 'device-b', encryptedHmacSecretRef: 'vault:hmac:b', label: 'CLI B' });

    await tenantA.credentials.insertEncrypted({ accountId: 'acct-a', ciphertext: 'enc:v2:ciphertext', keyId: 'key-a' });
    await tenantB.credentials.insertEncrypted({ accountId: 'acct-b', ciphertext: 'enc:v2:other', keyId: 'key-b' });

    await tenantA.snapshots.upsertLatest({
      accountId: 'acct-a',
      provider: 'anthropic',
      metricType: 'tokens',
      tier: 'official',
      unit: 'tokens',
      value: '100',
      resetAt: null,
      lastCheckedAt: at('2026-06-05T10:00:00.000Z'),
      isStale: false,
      source: 'collector',
      confidence: 'high',
      provenance: { receipt: 'newer' },
    });
    await tenantA.snapshots.upsertLatest({
      accountId: 'acct-a',
      provider: 'anthropic',
      metricType: 'tokens',
      tier: 'official',
      unit: 'tokens',
      value: '5',
      resetAt: null,
      lastCheckedAt: at('2026-06-05T09:00:00.000Z'),
      isStale: true,
      source: 'collector',
      confidence: 'low',
      provenance: { receipt: 'older' },
    });
    await tenantB.snapshots.upsertLatest({
      accountId: 'acct-b',
      provider: 'anthropic',
      metricType: 'tokens',
      tier: 'official',
      unit: 'tokens',
      value: '999',
      resetAt: null,
      lastCheckedAt: at('2026-06-05T11:00:00.000Z'),
      isStale: false,
      source: 'collector',
      confidence: 'high',
      provenance: { receipt: 'tenant-b' },
    });

    await expect(tenantA.devices.get('device-b')).resolves.toBeNull();
    await expect(tenantA.credentials.listForAccount('acct-b')).resolves.toEqual([]);
    await expect(tenantA.snapshots.listLatestForAccount('acct-a')).resolves.toEqual([
      expect.objectContaining({ tenantId: 'tenant-a', accountId: 'acct-a', value: '100', isStale: false }),
    ]);
  });

  it('records consent and nonce receipts without leaking duplicate lookups across tenants', async () => {
    const store = createMemoryTenantStore();
    const tenantA = withTenant(store, 'tenant-a');
    const tenantB = withTenant(store, 'tenant-b');
    const deliveryId = '11111111-1111-4111-8111-111111111111';

    await tenantA.accounts.upsert({ accountId: 'acct-a', provider: 'anthropic', label: 'A', tier: 'official' });
    await tenantA.devices.upsert({ deviceId: 'device-a', encryptedHmacSecretRef: 'vault:hmac:a', label: 'CLI A' });
    await tenantB.devices.upsert({ deviceId: 'device-b', encryptedHmacSecretRef: 'vault:hmac:b', label: 'CLI B' });

    await tenantA.consent.insert({
      accountId: 'acct-a',
      deviceId: 'device-a',
      action: 'grant:collector:anthropic',
      actorId: 'user-a',
      provenance: { version: '2026-06-05' },
    });

    await expect(tenantA.consent.latest('grant:collector:anthropic')).resolves.toEqual(
      expect.objectContaining({ tenantId: 'tenant-a', accountId: 'acct-a' }),
    );
    await expect(tenantB.consent.latest('grant:collector:anthropic')).resolves.toBeNull();

    const first = await tenantA.nonces.recordReceipt({
      deliveryId,
      deviceId: 'device-a',
      receivedAt: at('2026-06-05T10:00:00.000Z'),
      expiresAt: at('2026-06-05T10:05:00.000Z'),
    });
    const duplicate = await tenantA.nonces.recordReceipt({
      deliveryId,
      deviceId: 'device-a',
      receivedAt: at('2026-06-05T10:01:00.000Z'),
      expiresAt: at('2026-06-05T10:06:00.000Z'),
    });

    if (!first || !duplicate) {
      throw new Error('expected tenant-owned nonce receipt writes to succeed');
    }

    expect(first.inserted).toBe(true);
    expect(duplicate).toEqual({ inserted: false, row: first.row });
    await expect(tenantB.nonces.findReceipt(deliveryId, 'device-b')).resolves.toBeNull();
  });
});

describe('Task 6 migration SQL', () => {
  it('adds tenant query indexes and latest-wins constraints without destructive statements', () => {
    expect(task6MigrationSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "usage_snapshots_latest_unique_idx"');
    expect(task6MigrationSql).toContain('CREATE INDEX IF NOT EXISTS "encrypted_credentials_account_idx"');
    expect(task6MigrationSql).toContain('ALTER INDEX IF EXISTS "usage_snapshots_account_metric_idx"');
    expect(task6MigrationSql).not.toMatch(/DROP\s+(TABLE|COLUMN)|TRUNCATE/i);
  });
});
