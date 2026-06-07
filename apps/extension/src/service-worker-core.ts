/**
 * Resumable sweep core for the MV3 service worker.
 *
 * MV3 service workers are ephemeral: Chrome can terminate the worker between
 * (or even during) alarms, so a multi-account sweep must survive interruption.
 * This module persists ordered progress to a `StorageArea` after each account
 * completes, so when the worker is revived (next alarm / startup) it RESUMES the
 * in-flight run by skipping already-completed accounts instead of re-pushing
 * them. Account order is preserved across resumes.
 *
 * The persisted state is keyed to the exact ordered account set; if the account
 * set changes between runs the stale state is discarded and a fresh run starts.
 */
import type { SweepAccount, SweepAccountResult } from './sweep';

export const SWEEP_STATE_KEY = 'extension:sweep:state:v1';

/** Persisted progress for an in-flight (possibly interrupted) sweep run. */
export interface PersistedSweepState {
  readonly runId: string;
  readonly startedAt: number;
  /** Ordered account ids for this run (identity of the run). */
  readonly order: readonly string[];
  /** Account ids already completed (pushed or finished). */
  readonly completed: readonly string[];
}

/** Injectable persistent storage (adapts `chrome.storage.local` in the SW). */
export interface StorageArea {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface ResumableSweepLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ResumableSweepDependencies {
  readonly storage: StorageArea;
  readonly accounts: readonly SweepAccount[];
  /** Sweeps one account (cookie-swap -> collect -> push). Never throws. */
  readonly sweepAccount: (account: SweepAccount) => Promise<SweepAccountResult>;
  readonly now?: () => number;
  readonly newRunId?: () => string;
  readonly logger?: ResumableSweepLogger;
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((value, index) => value === b[index]);
}

function isPersistedState(value: unknown): value is PersistedSweepState {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.runId === 'string' &&
    typeof candidate.startedAt === 'number' &&
    Array.isArray(candidate.order) &&
    Array.isArray(candidate.completed)
  );
}

async function loadState(storage: StorageArea): Promise<PersistedSweepState | undefined> {
  const raw = await storage.get(SWEEP_STATE_KEY);
  return isPersistedState(raw) ? raw : undefined;
}

/**
 * Run (or resume) a sweep across all accounts, persisting progress after each
 * account so an interrupted MV3 worker can pick up where it left off.
 *
 * Returns the results for the accounts that were actually swept in THIS
 * invocation (already-completed accounts from a prior interrupted run are
 * skipped and not re-included).
 */
export async function runResumableSweep(
  deps: ResumableSweepDependencies,
): Promise<SweepAccountResult[]> {
  const now = deps.now ?? Date.now;
  const order = deps.accounts.map((account) => account.accountId);

  let state = await loadState(deps.storage);
  if (state && sameOrder(state.order, order)) {
    deps.logger?.info('resuming interrupted sweep', {
      runId: state.runId,
      completed: state.completed.length,
      total: order.length,
    });
  } else {
    state = {
      runId: deps.newRunId?.() ?? `sweep-${now()}`,
      startedAt: now(),
      order,
      completed: [],
    };
    await deps.storage.set(SWEEP_STATE_KEY, state);
  }

  const completed = new Set<string>(state.completed);
  const results: SweepAccountResult[] = [];

  for (const account of deps.accounts) {
    if (completed.has(account.accountId)) {
      continue; // already done in a prior (interrupted) run -> resume skips it
    }

    const result = await deps.sweepAccount(account);
    results.push(result);
    completed.add(account.accountId);

    state = { ...state, completed: [...completed] };
    await deps.storage.set(SWEEP_STATE_KEY, state); // checkpoint for SW resume
  }

  await deps.storage.remove(SWEEP_STATE_KEY); // clear once the run is complete
  return results;
}
