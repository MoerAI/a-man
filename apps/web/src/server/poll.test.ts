import type { AdapterContext, ProviderAdapter } from 'adapter-core';
import { createMemoryTenantStore, withTenant } from 'db';
import { createPollGovernor, type PollGovernor } from 'poll-governor';
import type { NormalizedMetric } from 'shared-schema';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CRON_SECRET_HEADER, handlePollCron, TENANT_ID_HEADER, type PollDependencies } from './poll';

const NOW_MS = Date.parse('2026-06-05T10:00:00.000Z');
const NOW_ISO = '2026-06-05T10:00:00.000Z';

function metric(accountId = 'acct_openai'): NormalizedMetric {
  return {
    provider: 'openai',
    accountId,
    metricType: 'requests',
    tier: 'official',
    unit: 'requests',
    value: 42,
    lastCheckedAt: NOW_ISO,
    isStale: false,
    source: 'server',
    confidence: 'high',
  };
}

class RecordingAdapter implements ProviderAdapter {
  readonly id = 'openai';
  readonly tier = 'official';
  readonly runtime = 'server';
  readonly killSwitchKey = 'adapter.openai.disabled';
  readonly fetchUsage = vi.fn(async (_ctx: AdapterContext) => [metric()]);
  parse(raw: unknown): NormalizedMetric[] {
    return raw as NormalizedMetric[];
  }
}

describe('handlePollCron', () => {
  let store: ReturnType<typeof createMemoryTenantStore>;
  let governor: PollGovernor<NormalizedMetric[]>;
  let adapter: RecordingAdapter;
  let dependencies: PollDependencies;

  beforeEach(async () => {
    store = createMemoryTenantStore();
    governor = createPollGovernor<NormalizedMetric[]>({ now: () => NOW_MS });
    adapter = new RecordingAdapter();
    await withTenant(store, 'tenant_a', () => new Date(NOW_MS)).tenants.upsert({ tenantId: 'tenant_a', label: 'Tenant A' });
    await withTenant(store, 'tenant_b', () => new Date(NOW_MS)).tenants.upsert({ tenantId: 'tenant_b', label: 'Tenant B' });
    await withTenant(store, 'tenant_a', () => new Date(NOW_MS)).accounts.upsert({
      accountId: 'acct_openai',
      provider: 'openai',
      label: 'OpenAI',
      tier: 'official',
    });
    await withTenant(store, 'tenant_b', () => new Date(NOW_MS)).accounts.upsert({
      accountId: 'acct_other',
      provider: 'openai',
      label: 'Other OpenAI',
      tier: 'official',
    });
    dependencies = {
      store,
      cronSecret: 'cron_secret',
      credentials: { get: vi.fn(async () => 'credential') },
      governor,
      createAdapters: vi.fn(() => [adapter]),
      now: () => NOW_MS,
    };
  });

  it('polls a tenant-owned account and writes ingestion-compatible snapshots', async () => {
    const response = await handlePollCron(
      {
        headers: { [CRON_SECRET_HEADER]: 'cron_secret', [TENANT_ID_HEADER]: 'tenant_a' },
        body: { accountId: 'acct_openai', triggerId: 'trigger_1' },
      },
      dependencies,
    );

    expect(response.status).toBe(200);
    expect(adapter.fetchUsage).toHaveBeenCalledTimes(1);
    expect(store.snapshots).toHaveLength(1);
    expect(store.snapshots[0]).toMatchObject({ tenantId: 'tenant_a', accountId: 'acct_openai', provider: 'openai' });
  });

  it('blocks payload tenant override before adapter fetch', async () => {
    const response = await handlePollCron(
      {
        headers: { [CRON_SECRET_HEADER]: 'cron_secret', [TENANT_ID_HEADER]: 'tenant_a' },
        body: { tenantId: 'tenant_b', accountId: 'acct_openai' },
      },
      dependencies,
    );

    expect(response).toEqual({ status: 403, body: { error: 'tenant_override_forbidden' } });
    expect(adapter.fetchUsage).not.toHaveBeenCalled();
    expect(store.snapshots).toHaveLength(0);
  });

  it('blocks out-of-scope account mutation for another tenant', async () => {
    const response = await handlePollCron(
      {
        headers: { [CRON_SECRET_HEADER]: 'cron_secret', [TENANT_ID_HEADER]: 'tenant_a' },
        body: { accountId: 'acct_other' },
      },
      dependencies,
    );

    expect(response).toEqual({ status: 404, body: { error: 'account_not_found' } });
    expect(adapter.fetchUsage).not.toHaveBeenCalled();
    expect(store.snapshots).toHaveLength(0);
  });

  it('returns 429 without adapter fetch when governor backoff is active', async () => {
    governor.recordFailure('acct_openai', { retryAfter: '60' });

    const response = await handlePollCron(
      {
        headers: { [CRON_SECRET_HEADER]: 'cron_secret', [TENANT_ID_HEADER]: 'tenant_a' },
        body: { accountId: 'acct_openai' },
      },
      dependencies,
    );

    expect(response).toEqual({ status: 429, body: { error: 'poll_backoff_active' } });
    expect(adapter.fetchUsage).not.toHaveBeenCalled();
  });

  it('blocks replayed trigger IDs', async () => {
    const seen = new Set<string>();
    dependencies.triggerRecorder = ({ tenantId, accountId, triggerId }) => {
      const key = `${tenantId}:${accountId}:${triggerId}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    };
    const request = {
      headers: { [CRON_SECRET_HEADER]: 'cron_secret', [TENANT_ID_HEADER]: 'tenant_a' },
      body: { accountId: 'acct_openai', triggerId: 'same-trigger' },
    };

    await expect(handlePollCron(request, dependencies)).resolves.toMatchObject({ status: 200 });
    await expect(handlePollCron(request, dependencies)).resolves.toEqual({
      status: 409,
      body: { error: 'replay_detected' },
    });
  });
});
