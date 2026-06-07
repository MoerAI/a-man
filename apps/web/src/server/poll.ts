/* global Headers */
import type { AdapterContext, AdapterLogger, ProviderAdapter } from 'adapter-core';
import { type Account, type TenantScopedStore, withTenant } from 'db';
import type { PollGovernor } from 'poll-governor';
import type { NormalizedMetric } from 'shared-schema';

export const CRON_SECRET_HEADER = 'x-cron-secret';
export const TENANT_ID_HEADER = 'x-tenant-id';
export const TRIGGER_ID_HEADER = 'x-trigger-id';

export type TrustedTenantContext = {
  tenantId: string;
  actor: 'cron' | 'session';
};

export type PollPayload = {
  accountId?: unknown;
  provider?: unknown;
  tenantId?: unknown;
  triggerId?: unknown;
};

export type PollRequest = {
  headers: Headers | Record<string, string | undefined>;
  body?: PollPayload | null;
};

export type PollResponse = {
  status: 200 | 400 | 401 | 403 | 404 | 409 | 429 | 503;
  body: { ok: true; written: number; metrics: NormalizedMetric[] } | { error: string };
};

export type TriggerRecorder = (input: {
  tenantId: string;
  accountId: string;
  triggerId: string;
  receivedAt: Date;
}) => Promise<boolean> | boolean;

export type CredentialAccessor = AdapterContext['credentials'];

export type AdapterFactory = (input: {
  tenantId: string;
  account: Account;
  governor: PollGovernor<NormalizedMetric[]>;
}) => ProviderAdapter[];

export type PollDependencies = {
  store: TenantScopedStore;
  cronSecret: string;
  credentials: CredentialAccessor;
  governor: PollGovernor<NormalizedMetric[]>;
  createAdapters: AdapterFactory;
  triggerRecorder?: TriggerRecorder;
  killSwitches?: ReadonlySet<string>;
  logger?: AdapterLogger;
  now?: () => number;
};

const noopLogger: AdapterLogger = {
  info() {},
  warn() {},
  error() {},
};

export async function handlePollCron(request: PollRequest, dependencies: PollDependencies): Promise<PollResponse> {
  const trustedTenant = resolveTrustedTenant(request, dependencies.cronSecret);
  if (!trustedTenant) {
    return error(401, 'unauthorized');
  }

  const payload = request.body ?? {};
  if (typeof payload.tenantId === 'string' && payload.tenantId !== trustedTenant.tenantId) {
    return error(403, 'tenant_override_forbidden');
  }

  if (payload.tenantId !== undefined && typeof payload.tenantId !== 'string') {
    return error(400, 'invalid_tenant_override');
  }

  if (typeof payload.accountId !== 'string' || payload.accountId.length === 0) {
    return error(400, 'account_required');
  }

  const triggerId = resolveTriggerId(request, payload);
  if (triggerId) {
    const inserted = await recordTrigger(triggerId, trustedTenant.tenantId, payload.accountId, dependencies);
    if (!inserted) {
      return error(409, 'replay_detected');
    }
  }

  const tenant = withTenant(dependencies.store, trustedTenant.tenantId, () => new Date(dependencies.now?.() ?? Date.now()));
  const account = await tenant.accounts.get(payload.accountId);
  if (!account) {
    return error(404, 'account_not_found');
  }

  if (typeof payload.provider === 'string' && payload.provider !== account.provider) {
    return error(403, 'account_provider_mismatch');
  }

  if (payload.provider !== undefined && typeof payload.provider !== 'string') {
    return error(400, 'invalid_provider');
  }

  const adapters = dependencies.createAdapters({ tenantId: trustedTenant.tenantId, account, governor: dependencies.governor });
  if (adapters.length === 0) {
    return error(404, 'adapter_not_configured');
  }

  const allMetrics: NormalizedMetric[] = [];
  for (const adapter of adapters) {
    const killSwitch = ensureKillSwitchOpen(adapter, dependencies.killSwitches);
    if (!killSwitch.allowed) {
      return error(503, 'adapter_disabled');
    }

    const governorDecision = ensureGovernorAllows(dependencies.governor, account.accountId);
    if (!governorDecision.allowed) {
      return error(429, 'poll_backoff_active');
    }

    const verifiedAccount = await verifyTenantAccount(tenant, account.accountId, adapter.id);
    if (!verifiedAccount) {
      return error(403, 'tenant_account_mismatch');
    }

    const metrics = await adapter.fetchUsage(createAdapterContext(dependencies));
    const usableMetrics = fallbackMetrics(metrics, adapter.id, account.accountId);
    for (const metric of usableMetrics) {
      const snapshot = await tenant.snapshots.upsertLatest(toSnapshotInput(metric));
      if (!snapshot) {
        return error(403, 'tenant_account_mismatch');
      }
      allMetrics.push(metric);
    }
  }

  return { status: 200, body: { ok: true, written: allMetrics.length, metrics: allMetrics } };
}

function resolveTrustedTenant(request: PollRequest, cronSecret: string): TrustedTenantContext | null {
  const providedSecret = getHeader(request.headers, CRON_SECRET_HEADER);
  const tenantId = getHeader(request.headers, TENANT_ID_HEADER);
  if (providedSecret !== cronSecret || !tenantId) {
    return null;
  }

  return { tenantId, actor: 'cron' };
}

function resolveTriggerId(request: PollRequest, payload: PollPayload): string | null {
  if (typeof payload.triggerId === 'string' && payload.triggerId.length > 0) {
    return payload.triggerId;
  }

  const headerTrigger = getHeader(request.headers, TRIGGER_ID_HEADER);
  return headerTrigger && headerTrigger.length > 0 ? headerTrigger : null;
}

async function recordTrigger(
  triggerId: string,
  tenantId: string,
  accountId: string,
  dependencies: PollDependencies,
): Promise<boolean> {
  if (!dependencies.triggerRecorder) {
    return true;
  }

  return dependencies.triggerRecorder({
    tenantId,
    accountId,
    triggerId,
    receivedAt: new Date(dependencies.now?.() ?? Date.now()),
  });
}

function ensureKillSwitchOpen(adapter: ProviderAdapter, killSwitches: ReadonlySet<string> | undefined) {
  return { allowed: !killSwitches?.has(adapter.killSwitchKey) } as const;
}

function ensureGovernorAllows(governor: PollGovernor<NormalizedMetric[]>, accountId: string) {
  return governor.shouldPoll(accountId);
}

async function verifyTenantAccount(
  tenant: ReturnType<typeof withTenant>,
  accountId: string,
  adapterId: string,
): Promise<Account | null> {
  const account = await tenant.accounts.get(accountId);
  return account && account.provider === adapterId ? account : null;
}

function createAdapterContext(dependencies: PollDependencies): AdapterContext {
  return {
    credentials: dependencies.credentials,
    pollGovernor: {
      isKillSwitchEnabled: (key) => dependencies.killSwitches?.has(key) ?? false,
    },
    logger: dependencies.logger ?? noopLogger,
    emitDrift: (event) => dependencies.logger?.warn('adapter drift detected', { adapterId: event.adapterId }),
  };
}

function fallbackMetrics(metrics: NormalizedMetric[], adapterId: string, accountId: string): NormalizedMetric[] {
  return metrics.filter((metric) => metric.provider === adapterId && metric.accountId === accountId);
}

function toSnapshotInput(metric: NormalizedMetric) {
  return {
    accountId: metric.accountId,
    provider: metric.provider,
    metricType: metric.metricType,
    tier: metric.tier,
    unit: metric.unit,
    value: metric.value.toString(),
    resetAt: metric.resetAt ? new Date(metric.resetAt) : null,
    lastCheckedAt: new Date(metric.lastCheckedAt),
    isStale: metric.isStale,
    source: metric.source,
    confidence: metric.confidence,
    provenance: {
      provider: metric.provider,
      accountId: metric.accountId,
    },
  };
}

function getHeader(headers: PollRequest['headers'], name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get: (headerName: string) => string | null | undefined }).get(name) ?? undefined;
  }

  return (headers as Record<string, string | undefined>)[name];
}

function error(status: PollResponse['status'], reason: string): PollResponse {
  return { status, body: { error: reason } };
}
