import type { TenantScopedStore } from 'db';
import { assertNoSecrets } from 'secret-guard';

export type DeleteResult = {
  deleted: {
    accounts: number;
    credentials: number;
    snapshots: number;
    devices: number;
    consent: number;
    nonces: number;
  };
};

export type ExportedAccount = {
  accountId: string;
  tenantId: string;
  provider: string;
  label: string;
  tier: string;
  createdAt: string;
  updatedAt: string;
};

export type ExportedSnapshot = {
  snapshotId: string;
  tenantId: string;
  accountId: string;
  provider: string;
  metricType: string;
  tier: string;
  unit: string;
  value: string;
  resetAt: string | null;
  lastCheckedAt: string;
  isStale: boolean;
  source: string;
  confidence: string;
  provenance: unknown;
  createdAt: string;
};

export type TenantExport = {
  tenantId: string;
  exportedAt: string;
  accounts: ExportedAccount[];
  snapshots: ExportedSnapshot[];
};

export type RevokeResult = {
  revoked: boolean;
  purgedSnapshots: number;
};

/**
 * Purges ALL rows for a tenant across accounts, encrypted_credentials,
 * usage_snapshots, devices, consent ledger, and ingestion nonces.
 * Returns counts of what was removed. No soft-delete.
 */
export async function deleteTenantData(
  store: TenantScopedStore,
  tenantId: string,
): Promise<DeleteResult> {
  // Collect tenant's account IDs for credential purge
  const tenantAccountIds = new Set(
    store.accounts.filter((a) => a.tenantId === tenantId).map((a) => a.accountId),
  );

  const beforeAccounts = store.accounts.length;
  store.accounts = store.accounts.filter((a) => a.tenantId !== tenantId);
  const deletedAccounts = beforeAccounts - store.accounts.length;

  const beforeCredentials = store.credentials.length;
  store.credentials = store.credentials.filter((c) => !tenantAccountIds.has(c.accountId));
  const deletedCredentials = beforeCredentials - store.credentials.length;

  const beforeSnapshots = store.snapshots.length;
  store.snapshots = store.snapshots.filter((s) => s.tenantId !== tenantId);
  const deletedSnapshots = beforeSnapshots - store.snapshots.length;

  const beforeDevices = store.devices.length;
  store.devices = store.devices.filter((d) => d.tenantId !== tenantId);
  const deletedDevices = beforeDevices - store.devices.length;

  const beforeConsent = store.consent.length;
  store.consent = store.consent.filter((c) => c.tenantId !== tenantId);
  const deletedConsent = beforeConsent - store.consent.length;

  const beforeNonces = store.nonces.length;
  store.nonces = store.nonces.filter((n) => n.tenantId !== tenantId);
  const deletedNonces = beforeNonces - store.nonces.length;

  return {
    deleted: {
      accounts: deletedAccounts,
      credentials: deletedCredentials,
      snapshots: deletedSnapshots,
      devices: deletedDevices,
      consent: deletedConsent,
      nonces: deletedNonces,
    },
  };
}

/**
 * Exports a JSON-serializable object containing accounts + usage snapshots
 * for the tenant. EXCLUDES all secret material. Runs the export through
 * secret-guard's assertNoSecrets before returning.
 */
export async function exportTenantData(
  store: TenantScopedStore,
  tenantId: string,
  now?: () => Date,
): Promise<TenantExport> {
  const exportedAt = (now ? now() : new Date()).toISOString();

  const accounts: ExportedAccount[] = store.accounts
    .filter((a) => a.tenantId === tenantId)
    .map((a) => ({
      accountId: a.accountId,
      tenantId: a.tenantId,
      provider: a.provider,
      label: a.label,
      tier: a.tier,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    }));

  const snapshots: ExportedSnapshot[] = store.snapshots
    .filter((s) => s.tenantId === tenantId)
    .map((s) => ({
      snapshotId: s.snapshotId,
      tenantId: s.tenantId,
      accountId: s.accountId,
      provider: s.provider,
      metricType: s.metricType,
      tier: s.tier,
      unit: s.unit,
      value: s.value,
      resetAt: s.resetAt ? s.resetAt.toISOString() : null,
      lastCheckedAt: s.lastCheckedAt.toISOString(),
      isStale: s.isStale,
      source: s.source,
      confidence: s.confidence,
      provenance: s.provenance,
      createdAt: s.createdAt.toISOString(),
    }));

  const exportPayload: TenantExport = {
    tenantId,
    exportedAt,
    accounts,
    snapshots,
  };

  // Egress gate: block if any secret-shaped values are present
  assertNoSecrets(exportPayload);

  return exportPayload;
}

/**
 * Fail-closed account revocation (EC10). Removes the account's encrypted
 * credentials AND purges that account's usage snapshots, then deletes the
 * account row. Tenant-scoped: refuses if the account does not belong to
 * the tenant.
 */
export async function revokeAccount(
  store: TenantScopedStore,
  tenantId: string,
  accountId: string,
): Promise<RevokeResult> {
  // Tenant-scoped ownership check
  const account = store.accounts.find(
    (a) => a.tenantId === tenantId && a.accountId === accountId,
  );

  if (!account) {
    return { revoked: false, purgedSnapshots: 0 };
  }

  // Purge credentials for this account
  store.credentials = store.credentials.filter((c) => c.accountId !== accountId);

  // Purge snapshots for this account (tenant-scoped)
  const beforeSnapshots = store.snapshots.length;
  store.snapshots = store.snapshots.filter(
    (s) => !(s.tenantId === tenantId && s.accountId === accountId),
  );
  const purgedSnapshots = beforeSnapshots - store.snapshots.length;

  // Delete the account row
  store.accounts = store.accounts.filter(
    (a) => !(a.tenantId === tenantId && a.accountId === accountId),
  );

  return { revoked: true, purgedSnapshots };
}
