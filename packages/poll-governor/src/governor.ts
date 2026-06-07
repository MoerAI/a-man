/** Stable string identifier used to isolate one account's polling state. */
export type PollAccountId = string;

/** Result returned by injected jitter RNGs. Values are clamped to [0, 1]. */
export type PollGovernorRng = () => number;

/** Clock dependency used to keep tests deterministic. */
export type PollGovernorClock = () => number;

/** Inputs accepted when a provider reports Retry-After throttling. */
export interface RetryAfterSource {
  readonly retryAfter?: string | number | Date;
}

/** Public options for an in-memory poll governor instance. */
export interface PollGovernorOptions {
  /** Maximum token budget retained per account. */
  readonly bucketCapacity?: number;
  /** Number of tokens restored on each refill interval. */
  readonly refillTokens?: number;
  /** Milliseconds between token refills. */
  readonly refillIntervalMs?: number;
  /** Milliseconds a recorded result remains fresh enough to suppress polling. */
  readonly cacheTtlMs?: number;
  /** Base delay applied after the first failure. */
  readonly initialBackoffMs?: number;
  /** Maximum exponential backoff before jitter. */
  readonly maxBackoffMs?: number;
  /** Fractional jitter bound, e.g. 0.2 means +/-20%. */
  readonly jitterRatio?: number;
  /** Deterministic RNG for testable jitter. */
  readonly rng?: PollGovernorRng;
  /** Deterministic clock for fake-timer tests. */
  readonly now?: PollGovernorClock;
}

/** Machine-readable reason for a poll decision. */
export type PollDecisionReason =
  | 'allowed'
  | 'budget-exhausted'
  | 'cache-fresh'
  | 'backoff'
  | 'retry-after';

/** Pure decision result. Calling shouldPoll never performs probes or burns quota. */
export interface PollDecision {
  readonly allowed: boolean;
  readonly reason: PollDecisionReason;
  readonly nextPollAt?: string;
  readonly tokensRemaining: number;
  readonly cached: boolean;
}

/** Public cache metadata returned by getState. */
export interface PollCacheState<TResult> {
  readonly value: TResult;
  readonly cachedAt: string;
  readonly expiresAt: string;
  readonly isFresh: boolean;
}

/** Serializable account state snapshot for diagnostics and callers. */
export interface PollAccountState<TResult> {
  readonly accountId: PollAccountId;
  readonly tokensRemaining: number;
  readonly bucketCapacity: number;
  readonly failureCount: number;
  readonly lastResultAt?: string;
  readonly lastFailureAt?: string;
  readonly backoffUntil?: string;
  readonly retryAfterUntil?: string;
  readonly cache?: PollCacheState<TResult>;
}

/** Public in-memory governor API. */
export interface PollGovernor<TResult = unknown> {
  /** Return whether a real provider poll may be attempted for this account. */
  shouldPoll(accountId: PollAccountId): PollDecision;
  /** Record a successful real provider poll and optionally refresh the TTL cache. */
  recordResult(accountId: PollAccountId, result?: TResult): PollAccountState<TResult>;
  /** Record a failed real provider poll, consuming budget and applying Retry-After/backoff. */
  recordFailure(accountId: PollAccountId, err?: RetryAfterSource | unknown): PollAccountState<TResult>;
  /** Return a deterministic, side-effect-free snapshot after applying elapsed token refill. */
  getState(accountId: PollAccountId): PollAccountState<TResult>;
  /** Return only fresh cached results; stale cache entries remain visible through getState. */
  getCachedResult(accountId: PollAccountId): TResult | undefined;
  /** Clear all in-memory state for one account, useful when credentials/accounts are removed. */
  clear(accountId: PollAccountId): void;
}

interface InternalAccountState<TResult> {
  tokensRemaining: number;
  lastRefillAtMs: number;
  failureCount: number;
  lastResultAtMs?: number;
  lastFailureAtMs?: number;
  backoffUntilMs?: number;
  retryAfterUntilMs?: number;
  cache?: {
    value: TResult;
    cachedAtMs: number;
  };
}

interface ResolvedOptions {
  bucketCapacity: number;
  refillTokens: number;
  refillIntervalMs: number;
  cacheTtlMs: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  jitterRatio: number;
  rng: PollGovernorRng;
  now: PollGovernorClock;
}

const DEFAULT_BUCKET_CAPACITY = 6;
const DEFAULT_REFILL_TOKENS = 1;
const DEFAULT_REFILL_INTERVAL_MS = 60_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 300_000;
const DEFAULT_JITTER_RATIO = 0.2;
const LCG_MODULUS = 2_147_483_647;
const LCG_MULTIPLIER = 48_271;

/** Typed governor error for invalid configuration or account identifiers. */
export class PollGovernorError extends Error {
  public readonly code: 'invalid-account-id' | 'invalid-options';

  public constructor(code: 'invalid-account-id' | 'invalid-options', message: string) {
    super(message);
    this.name = 'PollGovernorError';
    this.code = code;
  }
}

/** Create a deterministic seeded RNG that returns values in the [0, 1] range. */
export function createSeededJitter(seed: number): PollGovernorRng {
  let state = Math.trunc(seed) % LCG_MODULUS;
  if (state <= 0) {
    state += LCG_MODULUS - 1;
  }

  return () => {
    state = (state * LCG_MULTIPLIER) % LCG_MODULUS;
    return state / LCG_MODULUS;
  };
}

/** Parse Retry-After seconds, numeric values, Date values, or HTTP-date strings. */
export function parseRetryAfter(value: string | number | Date | undefined, nowMs: number): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value instanceof Date) {
    const dateMs = value.getTime();
    return Number.isFinite(dateMs) && dateMs > nowMs ? dateMs : undefined;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? nowMs + value * 1_000 : undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return nowMs + seconds * 1_000;
  }

  const dateMs = Date.parse(trimmed);
  return Number.isFinite(dateMs) && dateMs > nowMs ? dateMs : undefined;
}

/** Create an isolated, in-memory poll governor with no external calls or global state. */
export function createPollGovernor<TResult = unknown>(options: PollGovernorOptions = {}): PollGovernor<TResult> {
  const resolved = resolveOptions(options);
  const accounts = new Map<PollAccountId, InternalAccountState<TResult>>();

  const getOrCreate = (accountId: PollAccountId): InternalAccountState<TResult> => {
    validateAccountId(accountId);
    const nowMs = resolved.now();
    const existing = accounts.get(accountId);
    if (existing !== undefined) {
      refill(existing, nowMs, resolved);
      return existing;
    }

    const created: InternalAccountState<TResult> = {
      tokensRemaining: resolved.bucketCapacity,
      lastRefillAtMs: nowMs,
      failureCount: 0,
    };
    accounts.set(accountId, created);
    return created;
  };

  return {
    shouldPoll(accountId) {
      const state = getOrCreate(accountId);
      const nowMs = resolved.now();
      const cache = toCacheState(state, nowMs, resolved.cacheTtlMs);
      if (cache?.isFresh === true) {
        return decision(false, 'cache-fresh', state, undefined, true);
      }

      const retryAfterUntilMs = activeUntil(state.retryAfterUntilMs, nowMs);
      if (retryAfterUntilMs !== undefined) {
        return decision(false, 'retry-after', state, retryAfterUntilMs, cache !== undefined);
      }

      const backoffUntilMs = activeUntil(state.backoffUntilMs, nowMs);
      if (backoffUntilMs !== undefined) {
        return decision(false, 'backoff', state, backoffUntilMs, cache !== undefined);
      }

      if (state.tokensRemaining < 1) {
        const nextTokenAtMs = state.lastRefillAtMs + resolved.refillIntervalMs;
        return decision(false, 'budget-exhausted', state, nextTokenAtMs, cache !== undefined);
      }

      return decision(true, 'allowed', state, undefined, cache !== undefined);
    },

    recordResult(accountId, result) {
      const state = getOrCreate(accountId);
      const nowMs = resolved.now();
      consumeToken(state);
      state.failureCount = 0;
      state.lastResultAtMs = nowMs;
      state.backoffUntilMs = undefined;
      state.retryAfterUntilMs = undefined;
      if (result !== undefined) {
        state.cache = {
          value: result,
          cachedAtMs: nowMs,
        };
      }
      return snapshot(accountId, state, nowMs, resolved);
    },

    recordFailure(accountId, err) {
      const state = getOrCreate(accountId);
      const nowMs = resolved.now();
      consumeToken(state);
      state.failureCount += 1;
      state.lastFailureAtMs = nowMs;

      const retryAfterUntilMs = parseRetryAfter(readRetryAfter(err), nowMs);
      state.retryAfterUntilMs = retryAfterUntilMs;
      state.backoffUntilMs = nowMs + withJitter(exponentialBackoffMs(state.failureCount, resolved), resolved);

      return snapshot(accountId, state, nowMs, resolved);
    },

    getState(accountId) {
      const state = getOrCreate(accountId);
      return snapshot(accountId, state, resolved.now(), resolved);
    },

    getCachedResult(accountId) {
      const state = getOrCreate(accountId);
      const cache = toCacheState(state, resolved.now(), resolved.cacheTtlMs);
      return cache?.isFresh === true ? cache.value : undefined;
    },

    clear(accountId) {
      validateAccountId(accountId);
      accounts.delete(accountId);
    },
  };
}

function resolveOptions(options: PollGovernorOptions): ResolvedOptions {
  const resolved: ResolvedOptions = {
    bucketCapacity: options.bucketCapacity ?? DEFAULT_BUCKET_CAPACITY,
    refillTokens: options.refillTokens ?? DEFAULT_REFILL_TOKENS,
    refillIntervalMs: options.refillIntervalMs ?? DEFAULT_REFILL_INTERVAL_MS,
    cacheTtlMs: options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
    initialBackoffMs: options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
    maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    jitterRatio: options.jitterRatio ?? DEFAULT_JITTER_RATIO,
    rng: options.rng ?? createSeededJitter(1),
    now: options.now ?? Date.now,
  };

  assertPositiveInteger('bucketCapacity', resolved.bucketCapacity);
  assertPositiveInteger('refillTokens', resolved.refillTokens);
  assertPositiveInteger('refillIntervalMs', resolved.refillIntervalMs);
  assertNonNegativeInteger('cacheTtlMs', resolved.cacheTtlMs);
  assertPositiveInteger('initialBackoffMs', resolved.initialBackoffMs);
  assertPositiveInteger('maxBackoffMs', resolved.maxBackoffMs);
  if (resolved.jitterRatio < 0 || resolved.jitterRatio > 1 || !Number.isFinite(resolved.jitterRatio)) {
    throw new PollGovernorError('invalid-options', 'jitterRatio must be a finite number between 0 and 1');
  }

  return resolved;
}

function validateAccountId(accountId: PollAccountId): void {
  if (typeof accountId !== 'string' || accountId.trim().length === 0) {
    throw new PollGovernorError('invalid-account-id', 'accountId must be a non-empty string');
  }
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new PollGovernorError('invalid-options', `${name} must be a positive integer`);
  }
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new PollGovernorError('invalid-options', `${name} must be a non-negative integer`);
  }
}

function refill<TResult>(state: InternalAccountState<TResult>, nowMs: number, options: ResolvedOptions): void {
  if (state.tokensRemaining >= options.bucketCapacity || nowMs < state.lastRefillAtMs + options.refillIntervalMs) {
    return;
  }

  const intervals = Math.floor((nowMs - state.lastRefillAtMs) / options.refillIntervalMs);
  state.tokensRemaining = Math.min(options.bucketCapacity, state.tokensRemaining + intervals * options.refillTokens);
  state.lastRefillAtMs += intervals * options.refillIntervalMs;
}

function consumeToken<TResult>(state: InternalAccountState<TResult>): void {
  state.tokensRemaining = Math.max(0, state.tokensRemaining - 1);
}

function exponentialBackoffMs(failureCount: number, options: ResolvedOptions): number {
  const multiplier = 2 ** Math.max(0, failureCount - 1);
  return Math.min(options.maxBackoffMs, options.initialBackoffMs * multiplier);
}

function withJitter(baseMs: number, options: ResolvedOptions): number {
  if (options.jitterRatio === 0) {
    return baseMs;
  }

  const boundedRandom = clamp(options.rng(), 0, 1);
  const offset = (boundedRandom * 2 - 1) * options.jitterRatio;
  return Math.max(0, Math.round(baseMs * (1 + offset)));
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function readRetryAfter(err: RetryAfterSource | unknown): string | number | Date | undefined {
  if (err === undefined || err === null || typeof err !== 'object' || !('retryAfter' in err)) {
    return undefined;
  }

  const retryAfter = (err as RetryAfterSource).retryAfter;
  if (typeof retryAfter === 'string' || typeof retryAfter === 'number' || retryAfter instanceof Date) {
    return retryAfter;
  }
  return undefined;
}

function activeUntil(untilMs: number | undefined, nowMs: number): number | undefined {
  return untilMs !== undefined && untilMs > nowMs ? untilMs : undefined;
}

function decision<TResult>(
  allowed: boolean,
  reason: PollDecisionReason,
  state: InternalAccountState<TResult>,
  nextPollAtMs: number | undefined,
  cached: boolean,
): PollDecision {
  return {
    allowed,
    reason,
    nextPollAt: nextPollAtMs === undefined ? undefined : toIso(nextPollAtMs),
    tokensRemaining: state.tokensRemaining,
    cached,
  };
}

function snapshot<TResult>(
  accountId: PollAccountId,
  state: InternalAccountState<TResult>,
  nowMs: number,
  options: ResolvedOptions,
): PollAccountState<TResult> {
  return {
    accountId,
    tokensRemaining: state.tokensRemaining,
    bucketCapacity: options.bucketCapacity,
    failureCount: state.failureCount,
    lastResultAt: toOptionalIso(state.lastResultAtMs),
    lastFailureAt: toOptionalIso(state.lastFailureAtMs),
    backoffUntil: toOptionalIso(activeUntil(state.backoffUntilMs, nowMs)),
    retryAfterUntil: toOptionalIso(activeUntil(state.retryAfterUntilMs, nowMs)),
    cache: toCacheState(state, nowMs, options.cacheTtlMs),
  };
}

function toCacheState<TResult>(
  state: InternalAccountState<TResult>,
  nowMs: number,
  cacheTtlMs: number,
): PollCacheState<TResult> | undefined {
  if (state.cache === undefined) {
    return undefined;
  }

  const expiresAtMs = state.cache.cachedAtMs + cacheTtlMs;
  return {
    value: state.cache.value,
    cachedAt: toIso(state.cache.cachedAtMs),
    expiresAt: toIso(expiresAtMs),
    isFresh: nowMs <= expiresAtMs,
  };
}

function toOptionalIso(valueMs: number | undefined): string | undefined {
  return valueMs === undefined ? undefined : toIso(valueMs);
}

function toIso(valueMs: number): string {
  return new Date(valueMs).toISOString();
}
