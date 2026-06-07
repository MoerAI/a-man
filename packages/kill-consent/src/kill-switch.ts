/** Injectable seam for DB-backed kill-switch overrides. */
export interface KillSwitchOverride {
  isDisabled(key: string): boolean;
}

/** Event payload emitted when a key auto-trips due to consecutive failures. */
export interface KillSwitchTripEvent {
  readonly key: string;
  readonly reason: string;
  readonly consecutiveFailures: number;
}

/** Options accepted by the kill-switch registry factory. */
export interface KillSwitchRegistryOptions {
  /** Keys that start out disabled. */
  readonly initiallyDisabled?: string[];
  /** Number of consecutive failures before auto-tripping a key (default 3). */
  readonly failureThreshold?: number;
  /** Optional DB-backed override that can force a key disabled externally. */
  readonly override?: KillSwitchOverride;
  /** Callback fired once when a key auto-trips. */
  readonly onTrip?: (event: KillSwitchTripEvent) => void;
}

/** Public kill-switch registry API. */
export interface KillSwitchRegistry {
  /** True if the key is manually disabled, auto-tripped, or override-disabled. */
  isDisabled(key: string): boolean;
  /** Manually disable a key. */
  disable(key: string): void;
  /** Clear manual disable, auto-trip, and failure counter for a key. */
  enable(key: string): void;
  /** Reset the consecutive-failure counter for a key. */
  recordSuccess(key: string): void;
  /** Increment consecutive failures; auto-trip when threshold is reached. */
  recordFailure(key: string, reason?: string): void;
}

interface KeyState {
  manuallyDisabled: boolean;
  autoTripped: boolean;
  consecutiveFailures: number;
  tripFired: boolean;
}

const DEFAULT_FAILURE_THRESHOLD = 3;

/** Create an isolated, in-memory kill-switch registry with per-key state. */
export function createKillSwitchRegistry(
  opts?: KillSwitchRegistryOptions,
): KillSwitchRegistry {
  const failureThreshold = opts?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  const override = opts?.override;
  const onTrip = opts?.onTrip;
  const keys = new Map<string, KeyState>();

  const getOrCreate = (key: string): KeyState => {
    const existing = keys.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created: KeyState = {
      manuallyDisabled: false,
      autoTripped: false,
      consecutiveFailures: 0,
      tripFired: false,
    };
    keys.set(key, created);
    return created;
  };

  // Seed initially-disabled keys
  if (opts?.initiallyDisabled) {
    for (const key of opts.initiallyDisabled) {
      const state = getOrCreate(key);
      state.manuallyDisabled = true;
    }
  }

  return {
    isDisabled(key: string): boolean {
      const state = getOrCreate(key);
      if (state.manuallyDisabled || state.autoTripped) {
        return true;
      }
      if (override?.isDisabled(key) === true) {
        return true;
      }
      return false;
    },

    disable(key: string): void {
      const state = getOrCreate(key);
      state.manuallyDisabled = true;
    },

    enable(key: string): void {
      const state = getOrCreate(key);
      state.manuallyDisabled = false;
      state.autoTripped = false;
      state.consecutiveFailures = 0;
      state.tripFired = false;
    },

    recordSuccess(key: string): void {
      const state = getOrCreate(key);
      state.consecutiveFailures = 0;
    },

    recordFailure(key: string, reason?: string): void {
      const state = getOrCreate(key);
      state.consecutiveFailures += 1;

      if (
        state.consecutiveFailures >= failureThreshold &&
        !state.tripFired
      ) {
        state.autoTripped = true;
        state.tripFired = true;
        onTrip?.({
          key,
          reason: reason ?? '',
          consecutiveFailures: state.consecutiveFailures,
        });
      }
    },
  };
}
