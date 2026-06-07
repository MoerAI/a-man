/**
 * Per-account usage sweep orchestration.
 *
 * For each configured account, IN THE GIVEN ORDER, the sweep:
 *   1. installs that account's cookies via cookie-swap (and restores the prior
 *      session afterwards, even on failure),
 *   2. runs the wired web collectors to produce normalized metrics,
 *   3. builds a `PushBatch` and pushes it (secret-guarded + signed) to ingestion.
 *
 * Account order is preserved because accounts are processed sequentially; a
 * failure on one account is isolated into its result and does not abort the
 * remaining accounts. Cookie restoration is owned by `withSwappedCookies`.
 */
import { PushBatch, type NormalizedMetric } from 'shared-schema';

import { type CookieRecord, type CookieStore, withSwappedCookies } from './cookie-swap';
import type { CollectorResult } from './collectors';
import type { PushResult } from './push';

/** One account to sweep, including its stored cookies for cookie-swap. */
export interface SweepAccount {
  readonly accountId: string;
  readonly provider: string;
  readonly tenantId: string;
  readonly deviceId: string;
  /** Cookie domain to swap for this provider session (e.g. `claude.ai`). */
  readonly cookieDomain: string;
  /** Stored cookies to install while collecting this account. */
  readonly cookies: readonly CookieRecord[];
}

export interface SweepLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface SweepDependencies {
  readonly cookieStore: CookieStore;
  /** Runs the wired collectors for an account (cookies already swapped in). */
  readonly collect: (account: SweepAccount) => Promise<CollectorResult>;
  /** Pushes a validated batch for an account (signs + secret-guards + POSTs). */
  readonly push: (batch: PushBatch, account: SweepAccount) => Promise<PushResult>;
  readonly logger?: SweepLogger;
}

export interface SweepAccountResult {
  readonly accountId: string;
  readonly provider: string;
  readonly pushed: boolean;
  readonly metricCount: number;
  readonly reauth: boolean;
  readonly domFallbackUsed: boolean;
  /** True when the batch was refused locally by the push gate. */
  readonly blocked: boolean;
  readonly error?: string;
}

function buildPushBatch(account: SweepAccount, metrics: NormalizedMetric[]): PushBatch {
  return {
    tenantId: account.tenantId,
    accountId: account.accountId,
    provider: account.provider,
    deviceId: account.deviceId,
    metrics,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** Sweep a single account: cookie-swap -> collect -> push. Never throws. */
export async function sweepAccount(
  account: SweepAccount,
  deps: SweepDependencies,
): Promise<SweepAccountResult> {
  const base = {
    accountId: account.accountId,
    provider: account.provider,
  };

  try {
    const collected = await withSwappedCookies(
      deps.cookieStore,
      account.cookieDomain,
      account.cookies,
      () => deps.collect(account),
    );

    if (collected.metrics.length === 0) {
      deps.logger?.info('sweep produced no metrics for account', {
        ...base,
        reauth: collected.reauth,
      });
      return {
        ...base,
        pushed: false,
        metricCount: 0,
        reauth: collected.reauth,
        domFallbackUsed: collected.domFallbackUsed,
        blocked: false,
      };
    }

    const batch = buildPushBatch(account, collected.metrics);
    const pushResult = await deps.push(batch, account);

    if (!pushResult.ok) {
      deps.logger?.warn('sweep push did not succeed', {
        ...base,
        blocked: pushResult.blocked,
        reason: pushResult.reason,
        status: pushResult.status,
      });
    }

    return {
      ...base,
      pushed: pushResult.ok,
      metricCount: collected.metrics.length,
      reauth: collected.reauth,
      domFallbackUsed: collected.domFallbackUsed,
      blocked: pushResult.blocked,
      error: pushResult.ok ? undefined : pushResult.reason,
    };
  } catch (error: unknown) {
    deps.logger?.warn('sweep account threw; isolated from remaining accounts', {
      ...base,
      error: errorMessage(error),
    });
    return {
      ...base,
      pushed: false,
      metricCount: 0,
      reauth: false,
      domFallbackUsed: false,
      blocked: false,
      error: errorMessage(error),
    };
  }
}

/**
 * Sweep all accounts sequentially in the provided order. Returns one result per
 * account, in the same order. A failing account is isolated (its error is
 * captured) and never blocks the accounts that follow.
 */
export async function runSweep(
  accounts: readonly SweepAccount[],
  deps: SweepDependencies,
): Promise<SweepAccountResult[]> {
  const results: SweepAccountResult[] = [];
  for (const account of accounts) {
    results.push(await sweepAccount(account, deps));
  }
  return results;
}
