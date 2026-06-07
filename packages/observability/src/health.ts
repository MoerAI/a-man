/**
 * Collector/adapter health surface.
 * Tracks last-success, consecutive-failure count, drift events,
 * and kill-switch state per collector key.
 * Pure, deterministic, injectable clock (no global mutable state).
 */

export interface CollectorHealth {
  key: string;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  consecutiveFailures: number;
  driftEvents: number;
  killSwitchDisabled: boolean;
  healthy: boolean;
}

export interface HealthRegistry {
  recordSuccess(key: string): void;
  recordFailure(key: string, reason?: string): void;
  recordDrift(key: string, detail?: string): void;
  setKillSwitch(key: string, disabled: boolean): void;
  get(key: string): CollectorHealth;
  snapshot(): Record<string, CollectorHealth>;
  /** Expose the injectable now function for buildHealthReport. */
  now(): number;
}

export interface HealthRegistryOptions {
  now?: () => number;
}

interface MutableKeyState {
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  consecutiveFailures: number;
  driftEvents: number;
  killSwitchDisabled: boolean;
}

export interface HealthReport {
  collectors: CollectorHealth[];
  generatedAt: number;
}

function defaultKeyState(): MutableKeyState {
  return {
    lastSuccessAt: null,
    lastFailureAt: null,
    consecutiveFailures: 0,
    driftEvents: 0,
    killSwitchDisabled: false,
  };
}

function isHealthy(state: MutableKeyState): boolean {
  return !state.killSwitchDisabled && state.consecutiveFailures === 0;
}

function toCollectorHealth(key: string, state: MutableKeyState): CollectorHealth {
  return {
    key,
    lastSuccessAt: state.lastSuccessAt,
    lastFailureAt: state.lastFailureAt,
    consecutiveFailures: state.consecutiveFailures,
    driftEvents: state.driftEvents,
    killSwitchDisabled: state.killSwitchDisabled,
    healthy: isHealthy(state),
  };
}

/**
 * Creates a health registry instance (factory pattern, no global state).
 * Accepts an injectable `now` function for deterministic testing.
 */
export function createHealthRegistry(opts?: HealthRegistryOptions): HealthRegistry {
  const nowFn = opts?.now ?? (() => Date.now());
  const keys = new Map<string, MutableKeyState>();

  function getOrCreate(key: string): MutableKeyState {
    let state = keys.get(key);
    if (!state) {
      state = defaultKeyState();
      keys.set(key, state);
    }
    return state;
  }

  return {
    recordSuccess(key: string): void {
      const state = getOrCreate(key);
      state.lastSuccessAt = nowFn();
      state.consecutiveFailures = 0;
    },

    recordFailure(key: string, _reason?: string): void {
      const state = getOrCreate(key);
      state.lastFailureAt = nowFn();
      state.consecutiveFailures += 1;
    },

    recordDrift(key: string, _detail?: string): void {
      const state = getOrCreate(key);
      state.lastFailureAt = nowFn();
      state.consecutiveFailures += 1;
      state.driftEvents += 1;
    },

    setKillSwitch(key: string, disabled: boolean): void {
      const state = getOrCreate(key);
      state.killSwitchDisabled = disabled;
    },

    get(key: string): CollectorHealth {
      const state = keys.get(key);
      if (!state) {
        return toCollectorHealth(key, defaultKeyState());
      }
      return toCollectorHealth(key, state);
    },

    snapshot(): Record<string, CollectorHealth> {
      const result: Record<string, CollectorHealth> = {};
      for (const [key, state] of keys) {
        result[key] = toCollectorHealth(key, state);
      }
      return result;
    },

    now(): number {
      return nowFn();
    },
  };
}

/**
 * Builds a health report from the registry.
 * Pure function producing the /api/health payload shape.
 */
export function buildHealthReport(registry: HealthRegistry): HealthReport {
  const snap = registry.snapshot();
  const collectors = Object.values(snap);
  return {
    collectors,
    generatedAt: registry.now(),
  };
}
