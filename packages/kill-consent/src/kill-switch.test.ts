import { describe, it, expect, vi } from 'vitest';
import { createKillSwitchRegistry, type KillSwitchOverride } from './kill-switch';

describe('createKillSwitchRegistry', () => {
  it('returns enabled by default for unknown keys', () => {
    const registry = createKillSwitchRegistry();
    expect(registry.isDisabled('adapter.openai.disabled')).toBe(false);
  });

  it('manual disable isolates one provider; other still enabled', () => {
    const registry = createKillSwitchRegistry();
    registry.disable('adapter.openai.disabled');

    expect(registry.isDisabled('adapter.openai.disabled')).toBe(true);
    expect(registry.isDisabled('adapter.anthropic.disabled')).toBe(false);
  });

  it('enable clears manual disable state', () => {
    const registry = createKillSwitchRegistry();
    registry.disable('adapter.openai.disabled');
    expect(registry.isDisabled('adapter.openai.disabled')).toBe(true);

    registry.enable('adapter.openai.disabled');
    expect(registry.isDisabled('adapter.openai.disabled')).toBe(false);
  });

  it('initiallyDisabled seeds disabled keys', () => {
    const registry = createKillSwitchRegistry({
      initiallyDisabled: ['adapter.glm.disabled', 'adapter.kimi.disabled'],
    });

    expect(registry.isDisabled('adapter.glm.disabled')).toBe(true);
    expect(registry.isDisabled('adapter.kimi.disabled')).toBe(true);
    expect(registry.isDisabled('adapter.openai.disabled')).toBe(false);
  });

  it('auto-trips after exactly failureThreshold consecutive failures', () => {
    const onTrip = vi.fn();
    const registry = createKillSwitchRegistry({
      failureThreshold: 3,
      onTrip,
    });

    const key = 'adapter.openai.disabled';

    registry.recordFailure(key, 'parse error');
    expect(registry.isDisabled(key)).toBe(false);
    expect(onTrip).not.toHaveBeenCalled();

    registry.recordFailure(key, 'parse error');
    expect(registry.isDisabled(key)).toBe(false);
    expect(onTrip).not.toHaveBeenCalled();

    registry.recordFailure(key, 'drift detected');
    expect(registry.isDisabled(key)).toBe(true);
    expect(onTrip).toHaveBeenCalledTimes(1);
    expect(onTrip).toHaveBeenCalledWith({
      key,
      reason: 'drift detected',
      consecutiveFailures: 3,
    });
  });

  it('onTrip fires only once even after additional failures beyond threshold', () => {
    const onTrip = vi.fn();
    const registry = createKillSwitchRegistry({
      failureThreshold: 2,
      onTrip,
    });

    const key = 'adapter.gemini.disabled';
    registry.recordFailure(key, 'err1');
    registry.recordFailure(key, 'err2');
    expect(onTrip).toHaveBeenCalledTimes(1);

    registry.recordFailure(key, 'err3');
    registry.recordFailure(key, 'err4');
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it('recordSuccess resets the counter so threshold is not reached', () => {
    const onTrip = vi.fn();
    const registry = createKillSwitchRegistry({
      failureThreshold: 3,
      onTrip,
    });

    const key = 'adapter.openai.disabled';
    registry.recordFailure(key, 'err1');
    registry.recordFailure(key, 'err2');
    registry.recordSuccess(key);

    registry.recordFailure(key, 'err3');
    registry.recordFailure(key, 'err4');
    expect(registry.isDisabled(key)).toBe(false);
    expect(onTrip).not.toHaveBeenCalled();

    registry.recordFailure(key, 'err5');
    expect(registry.isDisabled(key)).toBe(true);
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it('enable clears auto-trip and failure count', () => {
    const onTrip = vi.fn();
    const registry = createKillSwitchRegistry({
      failureThreshold: 2,
      onTrip,
    });

    const key = 'adapter.openai.disabled';
    registry.recordFailure(key, 'err1');
    registry.recordFailure(key, 'err2');
    expect(registry.isDisabled(key)).toBe(true);

    registry.enable(key);
    expect(registry.isDisabled(key)).toBe(false);

    registry.recordFailure(key, 'err3');
    expect(registry.isDisabled(key)).toBe(false);
  });

  it('injected override.isDisabled forces disabled even when not manually tripped', () => {
    const override: KillSwitchOverride = {
      isDisabled(key: string) {
        return key === 'adapter.glm.disabled';
      },
    };

    const registry = createKillSwitchRegistry({ override });

    expect(registry.isDisabled('adapter.glm.disabled')).toBe(true);
    expect(registry.isDisabled('adapter.openai.disabled')).toBe(false);
  });

  it('isDisabled returns true when override says disabled, regardless of enable()', () => {
    const override: KillSwitchOverride = {
      isDisabled(_key: string) {
        return true;
      },
    };

    const registry = createKillSwitchRegistry({ override });
    registry.enable('adapter.openai.disabled');
    expect(registry.isDisabled('adapter.openai.disabled')).toBe(true);
  });

  it('default failureThreshold is 3', () => {
    const onTrip = vi.fn();
    const registry = createKillSwitchRegistry({ onTrip });

    const key = 'adapter.test.disabled';
    registry.recordFailure(key);
    registry.recordFailure(key);
    expect(registry.isDisabled(key)).toBe(false);

    registry.recordFailure(key);
    expect(registry.isDisabled(key)).toBe(true);
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it('recordFailure with no reason uses empty string in onTrip event', () => {
    const onTrip = vi.fn();
    const registry = createKillSwitchRegistry({
      failureThreshold: 1,
      onTrip,
    });

    registry.recordFailure('adapter.test.disabled');
    expect(onTrip).toHaveBeenCalledWith({
      key: 'adapter.test.disabled',
      reason: '',
      consecutiveFailures: 1,
    });
  });

  it('per-provider isolation: tripping one key does not affect another', () => {
    const registry = createKillSwitchRegistry({ failureThreshold: 1 });

    registry.recordFailure('adapter.openai.disabled', 'err');
    expect(registry.isDisabled('adapter.openai.disabled')).toBe(true);
    expect(registry.isDisabled('adapter.anthropic.disabled')).toBe(false);
  });
});
