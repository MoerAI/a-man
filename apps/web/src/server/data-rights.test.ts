import { createMemoryTenantStore, withTenant } from 'db';
import { assertNoSecrets } from 'secret-guard';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteTenantData, exportTenantData, revokeAccount } from './data-rights';

const NOW = new Date('2026-06-05T12:00:00.000Z');
const clock = () => NOW;

function seed(store: ReturnType<typeof createMemoryTenantStore>) {
  const tenantA = withTenant(store, 'tenant_a', clock);
  const tenantB = withTenant(store, 'tenant_b', clock);

  return {
    async setup() {
      // Tenant A: 2 accounts, credentials, snapshots, device, consent, nonce
      await tenantA.tenants.upsert({ tenantId: 'tenant_a', label: 'Tenant A' });
      await tenantA.accounts.upsert({ accountId: 'acct_1', provider: 'openai', label: 'OpenAI 1', tier: 'official' });
      await tenantA.accounts.upsert({ accountId: 'acct_2', provider: 'anthropic', label: 'Claude', tier: 'official' });
      await tenantA.credentials.insertEncrypted({ accountId: 'acct_1', ciphertext: 'enc_aaa', keyId: 'key_1' });
      await tenantA.credentials.insertEncrypted({ accountId: 'acct_2', ciphertext: 'enc_bbb', keyId: 'key_2' });
      await tenantA.snapshots.upsertLatest({
        accountId: 'acct_1',
        provider: 'openai',
        metricType: 'requests',
        tier: 'official',
        unit: 'requests',
        value: '100',
        lastCheckedAt: NOW,
        isStale: false,
        source: 'server',
        confidence: 'high',
        provenance: { provider: 'openai', accountId: 'acct_1' },
      });
      await tenantA.snapshots.upsertLatest({
        accountId: 'acct_2',
        provider: 'anthropic',
        metricType: 'tokens',
        tier: 'official',
        unit: 'tokens',
        value: '5000',
        lastCheckedAt: NOW,
        isStale: false,
        source: 'server',
        confidence: 'high',
        provenance: { provider: 'anthropic', accountId: 'acct_2' },
      });
      await tenantA.devices.upsert({ deviceId: 'dev_1', encryptedHmacSecretRef: 'hmac_ref_a', label: 'Laptop' });
      await tenantA.consent.insert({ action: 'grant', actorId: 'user_1', provenance: { source: 'ui' } });
      await tenantA.nonces.recordReceipt({
        deliveryId: '11111111-1111-4111-8111-111111111111',
        deviceId: 'dev_1',
        receivedAt: NOW,
        expiresAt: new Date(NOW.getTime() + 300_000),
      });

      // Tenant B: 1 account, credential, snapshot, device, consent, nonce (must survive A operations)
      await tenantB.tenants.upsert({ tenantId: 'tenant_b', label: 'Tenant B' });
      await tenantB.accounts.upsert({ accountId: 'acct_b1', provider: 'gemini', label: 'Gemini', tier: 'official' });
      await tenantB.credentials.insertEncrypted({ accountId: 'acct_b1', ciphertext: 'enc_b1', keyId: 'key_b1' });
      await tenantB.snapshots.upsertLatest({
        accountId: 'acct_b1',
        provider: 'gemini',
        metricType: 'requests',
        tier: 'official',
        unit: 'requests',
        value: '200',
        lastCheckedAt: NOW,
        isStale: false,
        source: 'server',
        confidence: 'high',
        provenance: { provider: 'gemini', accountId: 'acct_b1' },
      });
      await tenantB.devices.upsert({ deviceId: 'dev_b1', encryptedHmacSecretRef: 'hmac_ref_b', label: 'Desktop' });
      await tenantB.consent.insert({ action: 'grant', actorId: 'user_b', provenance: { source: 'ui' } });
      await tenantB.nonces.recordReceipt({
        deliveryId: '22222222-2222-4222-8222-222222222222',
        deviceId: 'dev_b1',
        receivedAt: NOW,
        expiresAt: new Date(NOW.getTime() + 300_000),
      });
    },
  };
}

describe('deleteTenantData', () => {
  let store: ReturnType<typeof createMemoryTenantStore>;

  beforeEach(async () => {
    store = createMemoryTenantStore();
    await seed(store).setup();
  });

  it('purges all rows for the target tenant and returns correct counts', async () => {
    const result = await deleteTenantData(store, 'tenant_a');

    expect(result.deleted.accounts).toBe(2);
    expect(result.deleted.credentials).toBe(2);
    expect(result.deleted.snapshots).toBe(2);
    expect(result.deleted.devices).toBe(1);
    expect(result.deleted.consent).toBe(1);
    expect(result.deleted.nonces).toBe(1);

    // Verify rows are actually gone
    expect(store.accounts.filter((a) => a.tenantId === 'tenant_a')).toHaveLength(0);
    expect(store.credentials).toHaveLength(1); // only tenant_b's credential remains
    expect(store.snapshots.filter((s) => s.tenantId === 'tenant_a')).toHaveLength(0);
    expect(store.devices.filter((d) => d.tenantId === 'tenant_a')).toHaveLength(0);
    expect(store.consent.filter((c) => c.tenantId === 'tenant_a')).toHaveLength(0);
    expect(store.nonces.filter((n) => n.tenantId === 'tenant_a')).toHaveLength(0);
  });

  it('does not touch another tenant\'s rows (cross-tenant isolation)', async () => {
    await deleteTenantData(store, 'tenant_a');

    expect(store.accounts.filter((a) => a.tenantId === 'tenant_b')).toHaveLength(1);
    expect(store.credentials).toHaveLength(1);
    expect(store.credentials[0].accountId).toBe('acct_b1');
    expect(store.snapshots.filter((s) => s.tenantId === 'tenant_b')).toHaveLength(1);
    expect(store.devices.filter((d) => d.tenantId === 'tenant_b')).toHaveLength(1);
    expect(store.consent.filter((c) => c.tenantId === 'tenant_b')).toHaveLength(1);
    expect(store.nonces.filter((n) => n.tenantId === 'tenant_b')).toHaveLength(1);
  });

  it('returns zero counts for a tenant with no data', async () => {
    const result = await deleteTenantData(store, 'tenant_empty');

    expect(result.deleted.accounts).toBe(0);
    expect(result.deleted.credentials).toBe(0);
    expect(result.deleted.snapshots).toBe(0);
    expect(result.deleted.devices).toBe(0);
    expect(result.deleted.consent).toBe(0);
    expect(result.deleted.nonces).toBe(0);
  });
});

describe('exportTenantData', () => {
  let store: ReturnType<typeof createMemoryTenantStore>;

  beforeEach(async () => {
    store = createMemoryTenantStore();
    await seed(store).setup();
  });

  it('returns accounts and snapshots for the tenant', async () => {
    const exported = await exportTenantData(store, 'tenant_a');

    expect(exported.tenantId).toBe('tenant_a');
    expect(exported.exportedAt).toBeDefined();
    expect(exported.accounts).toHaveLength(2);
    expect(exported.snapshots).toHaveLength(2);
  });

  it('uses injected clock for exportedAt', async () => {
    const fixedNow = () => new Date('2026-01-01T00:00:00.000Z');
    const exported = await exportTenantData(store, 'tenant_a', fixedNow);

    expect(exported.exportedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('contains NO secret-shaped strings (assertNoSecrets passes)', async () => {
    const exported = await exportTenantData(store, 'tenant_a');

    // Should not throw — secret-guard validates no secret patterns
    expect(() => assertNoSecrets(exported)).not.toThrow();
  });

  it('does not contain ciphertext or encryptedHmacSecretRef fields anywhere', async () => {
    const exported = await exportTenantData(store, 'tenant_a');
    const json = JSON.stringify(exported);

    expect(json).not.toContain('ciphertext');
    expect(json).not.toContain('encryptedHmacSecretRef');
    expect(json).not.toContain('enc_aaa');
    expect(json).not.toContain('enc_bbb');
    expect(json).not.toContain('hmac_ref_a');
  });

  it('does not include credentials array', async () => {
    const exported = await exportTenantData(store, 'tenant_a');
    const json = JSON.stringify(exported);

    expect(json).not.toContain('"credentials"');
    expect(json).not.toContain('keyId');
  });

  it('does not include other tenant\'s data', async () => {
    const exported = await exportTenantData(store, 'tenant_a');

    const accountIds = exported.accounts.map((a) => a.accountId);
    expect(accountIds).not.toContain('acct_b1');

    const snapshotAccountIds = exported.snapshots.map((s) => s.accountId);
    expect(snapshotAccountIds).not.toContain('acct_b1');
  });

  it('returns empty arrays for a tenant with no data', async () => {
    const exported = await exportTenantData(store, 'tenant_empty');

    expect(exported.accounts).toHaveLength(0);
    expect(exported.snapshots).toHaveLength(0);
  });
});

describe('revokeAccount', () => {
  let store: ReturnType<typeof createMemoryTenantStore>;

  beforeEach(async () => {
    store = createMemoryTenantStore();
    await seed(store).setup();
  });

  it('removes the account\'s credentials, snapshots, and account row', async () => {
    const result = await revokeAccount(store, 'tenant_a', 'acct_1');

    expect(result.revoked).toBe(true);
    expect(result.purgedSnapshots).toBe(1);

    // Account row is gone
    const account = await withTenant(store, 'tenant_a', clock).accounts.get('acct_1');
    expect(account).toBeNull();

    // Credentials for acct_1 are gone
    expect(store.credentials.filter((c) => c.accountId === 'acct_1')).toHaveLength(0);

    // Snapshots for acct_1 are gone
    expect(store.snapshots.filter((s) => s.accountId === 'acct_1')).toHaveLength(0);
  });

  it('does not affect the other account in the same tenant', async () => {
    await revokeAccount(store, 'tenant_a', 'acct_1');

    // acct_2 still exists
    const account2 = await withTenant(store, 'tenant_a', clock).accounts.get('acct_2');
    expect(account2).not.toBeNull();
    expect(store.credentials.filter((c) => c.accountId === 'acct_2')).toHaveLength(1);
    expect(store.snapshots.filter((s) => s.accountId === 'acct_2')).toHaveLength(1);
  });

  it('refuses to revoke an account owned by another tenant', async () => {
    const result = await revokeAccount(store, 'tenant_a', 'acct_b1');

    expect(result.revoked).toBe(false);
    expect(result.purgedSnapshots).toBe(0);

    // Tenant B's account is still intact
    const account = await withTenant(store, 'tenant_b', clock).accounts.get('acct_b1');
    expect(account).not.toBeNull();
    expect(store.credentials.filter((c) => c.accountId === 'acct_b1')).toHaveLength(1);
    expect(store.snapshots.filter((s) => s.accountId === 'acct_b1')).toHaveLength(1);
  });

  it('refuses to revoke a nonexistent account', async () => {
    const result = await revokeAccount(store, 'tenant_a', 'acct_nonexistent');

    expect(result.revoked).toBe(false);
    expect(result.purgedSnapshots).toBe(0);
  });

  it('subsequent read of revoked account returns null', async () => {
    await revokeAccount(store, 'tenant_a', 'acct_1');

    const account = await withTenant(store, 'tenant_a', clock).accounts.get('acct_1');
    expect(account).toBeNull();
  });

  it('leaves no orphaned credentials after revocation', async () => {
    await revokeAccount(store, 'tenant_a', 'acct_1');

    // No credentials reference acct_1
    const orphaned = store.credentials.filter((c) => c.accountId === 'acct_1');
    expect(orphaned).toHaveLength(0);
  });
});
