/**
 * Reusable E2E harness that bridges the extension/CLI push path to the real
 * ingestion handler via an in-process function call (no network).
 *
 * Seeds an in-memory tenant store with a tenant, device, and accounts, then
 * exposes a `pushFetch` that signs a batch with the node HMAC signer and feeds
 * the request directly into `handleIngest`.
 */
import { randomUUID } from 'node:crypto';

import { createMemoryTenantStore, type TenantScopedStore } from 'db';
import { sign, type PushHeaders } from 'hmac';
import { handleIngest, type IngestResponse } from 'ingestion-api';
import { preSendGuard } from 'secret-guard';
import { NormalizedMetric, PushBatch } from 'shared-schema';

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

export const TENANT_ID = 'e2e-tenant-001';
export const DEVICE_ID = 'e2e-device-001';
export const HMAC_SECRET = 'e2e-test-hmac-secret-deterministic-key';
export const ENCRYPTED_SECRET_REF = 'ref:e2e-secret';

/** Fixed "now" used across the harness so HMAC freshness always passes. */
export const FIXED_NOW_MS = new Date('2025-06-01T12:00:00.000Z').getTime();
export const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

/* ------------------------------------------------------------------ */
/*  Account fixtures                                                   */
/* ------------------------------------------------------------------ */

export interface E2EAccount {
  accountId: string;
  provider: string;
  label: string;
  tier: 'official' | 'undocumented' | 'disallowed';
}

export const CLAUDE_ACCOUNT: E2EAccount = {
  accountId: 'acct-claude-01',
  provider: 'claude',
  label: 'Claude Pro (personal)',
  tier: 'undocumented',
};

export const CHATGPT_ACCOUNT_1: E2EAccount = {
  accountId: 'acct-chatgpt-01',
  provider: 'chatgpt',
  label: 'ChatGPT Plus (work)',
  tier: 'undocumented',
};

export const CHATGPT_ACCOUNT_2: E2EAccount = {
  accountId: 'acct-chatgpt-02',
  provider: 'chatgpt',
  label: 'ChatGPT Plus (personal)',
  tier: 'undocumented',
};

export const ALL_ACCOUNTS: readonly E2EAccount[] = [
  CLAUDE_ACCOUNT,
  CHATGPT_ACCOUNT_1,
  CHATGPT_ACCOUNT_2,
];

/* ------------------------------------------------------------------ */
/*  Push result                                                        */
/* ------------------------------------------------------------------ */

export interface PushResult {
  ok: boolean;
  status: number;
  rawBody: string;
  response: IngestResponse;
}

/* ------------------------------------------------------------------ */
/*  Harness                                                            */
/* ------------------------------------------------------------------ */

export interface E2EHarness {
  store: TenantScopedStore;
  /** Every raw JSON body that was pushed (for secret-egress scanning). */
  capturedBodies: string[];
  /** Sign a batch, run secret-guard, then feed into real handleIngest. */
  pushFetch: (batch: PushBatch) => Promise<PushResult>;
}

export function createE2EHarness(): E2EHarness {
  const store = createMemoryTenantStore();
  const capturedBodies: string[] = [];

  // Seed tenant
  store.tenants.push({
    tenantId: TENANT_ID,
    label: 'E2E Test Tenant',
    createdAt: new Date(FIXED_NOW_MS),
    updatedAt: new Date(FIXED_NOW_MS),
  });

  // Seed device with known HMAC secret ref
  store.devices.push({
    deviceId: DEVICE_ID,
    tenantId: TENANT_ID,
    encryptedHmacSecretRef: ENCRYPTED_SECRET_REF,
    label: 'E2E Test Device',
    createdAt: new Date(FIXED_NOW_MS),
    updatedAt: new Date(FIXED_NOW_MS),
  });

  // Seed accounts
  for (const account of ALL_ACCOUNTS) {
    store.accounts.push({
      accountId: account.accountId,
      tenantId: TENANT_ID,
      provider: account.provider,
      label: account.label,
      tier: account.tier,
      createdAt: new Date(FIXED_NOW_MS),
      updatedAt: new Date(FIXED_NOW_MS),
    });
  }

  const pushFetch = async (batch: PushBatch): Promise<PushResult> => {
    // 1. Validate batch
    const parsed = PushBatch.parse(batch);

    // 2. Secret-guard gate (REAL)
    const guard = preSendGuard(parsed);
    if (guard.block) {
      throw new Error(`Secret-guard blocked push: ${guard.reason}`);
    }

    // 3. Serialize
    const rawBody = JSON.stringify(parsed);
    capturedBodies.push(rawBody);

    // 4. Sign with the REAL node HMAC signer
    const headers: PushHeaders = sign(rawBody, HMAC_SECRET, {
      deviceId: DEVICE_ID,
      timestamp: FIXED_NOW_SEC,
      deliveryId: randomUUID(),
    });

    // 5. Feed into the REAL handleIngest
    const response = await handleIngest(
      { rawBody, headers },
      {
        store,
        resolveHmacSecret: () => HMAC_SECRET,
        now: () => FIXED_NOW_MS,
      },
    );

    return {
      ok: response.status === 200,
      status: response.status,
      rawBody,
      response,
    };
  };

  return { store, capturedBodies, pushFetch };
}

/* ------------------------------------------------------------------ */
/*  Metric builder helpers                                             */
/* ------------------------------------------------------------------ */

export function buildUtilizationMetric(
  account: E2EAccount,
  value: number,
  source: NormalizedMetric['source'],
): NormalizedMetric {
  return NormalizedMetric.parse({
    provider: account.provider,
    accountId: account.accountId,
    metricType: 'utilization_pct',
    tier: account.tier,
    unit: 'percent',
    value,
    lastCheckedAt: new Date(FIXED_NOW_MS).toISOString(),
    isStale: false,
    source,
    confidence: 'high',
    resetAt: new Date(FIXED_NOW_MS + 5 * 60 * 60 * 1000).toISOString(),
  });
}

export function buildPushBatch(
  account: E2EAccount,
  metrics: NormalizedMetric[],
): PushBatch {
  return PushBatch.parse({
    tenantId: TENANT_ID,
    accountId: account.accountId,
    provider: account.provider,
    deviceId: DEVICE_ID,
    metrics,
  });
}

/* ------------------------------------------------------------------ */
/*  Snapshot → DashboardAccount mapper                                 */
/* ------------------------------------------------------------------ */

export function snapshotsToDashboardAccounts(
  store: TenantScopedStore,
): Array<{
  provider: string;
  providerLabel: string;
  accountId: string;
  accountLabel: string;
  metrics: NormalizedMetric[];
}> {
  const accountMap = new Map<
    string,
    {
      provider: string;
      providerLabel: string;
      accountId: string;
      accountLabel: string;
      metrics: NormalizedMetric[];
    }
  >();

  for (const snapshot of store.snapshots.filter((s) => s.tenantId === TENANT_ID)) {
    const account = store.accounts.find(
      (a) => a.tenantId === TENANT_ID && a.accountId === snapshot.accountId,
    );
    if (!account) continue;

    let entry = accountMap.get(account.accountId);
    if (!entry) {
      entry = {
        provider: account.provider,
        providerLabel: account.provider.charAt(0).toUpperCase() + account.provider.slice(1),
        accountId: account.accountId,
        accountLabel: account.label,
        metrics: [],
      };
      accountMap.set(account.accountId, entry);
    }

    entry.metrics.push(
      NormalizedMetric.parse({
        provider: snapshot.provider,
        accountId: snapshot.accountId,
        metricType: snapshot.metricType,
        tier: snapshot.tier as NormalizedMetric['tier'],
        unit: snapshot.unit as NormalizedMetric['unit'],
        value: Number(snapshot.value),
        lastCheckedAt: snapshot.lastCheckedAt.toISOString(),
        isStale: snapshot.isStale,
        source: snapshot.source as NormalizedMetric['source'],
        confidence: snapshot.confidence as NormalizedMetric['confidence'],
        ...(snapshot.resetAt ? { resetAt: snapshot.resetAt.toISOString() } : {}),
      }),
    );
  }

  return Array.from(accountMap.values());
}
