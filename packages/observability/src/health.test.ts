import { describe, it, expect } from 'vitest';
import { createHealthRegistry, buildHealthReport, type CollectorHealth } from './health';

describe('createHealthRegistry', () => {
  function makeRegistry(startTime = 1000) {
    let time = startTime;
    return {
      registry: createHealthRegistry({ now: () => time }),
      tick: (ms: number) => { time += ms; },
      setTime: (ms: number) => { time = ms; },
      getTime: () => time,
    };
  }

  it('returns default health for an unknown key', () => {
    const { registry } = makeRegistry();
    const health = registry.get('openai');

    expect(health).toEqual({
      key: 'openai',
      lastSuccessAt: null,
      lastFailureAt: null,
      consecutiveFailures: 0,
      driftEvents: 0,
      killSwitchDisabled: false,
      healthy: true,
    });
  });

  it('recordFailure 3x → consecutiveFailures 3, healthy false', () => {
    const { registry, tick } = makeRegistry();

    registry.recordFailure('openai', 'timeout');
    tick(100);
    registry.recordFailure('openai', 'timeout');
    tick(100);
    registry.recordFailure('openai', 'timeout');

    const health = registry.get('openai');
    expect(health.consecutiveFailures).toBe(3);
    expect(health.healthy).toBe(false);
    expect(health.lastFailureAt).toBe(1200);
  });

  it('recordSuccess resets consecutiveFailures to 0 and healthy to true', () => {
    const { registry, tick } = makeRegistry();

    registry.recordFailure('openai');
    tick(100);
    registry.recordFailure('openai');
    tick(100);
    registry.recordFailure('openai');

    expect(registry.get('openai').consecutiveFailures).toBe(3);
    expect(registry.get('openai').healthy).toBe(false);

    tick(100);
    registry.recordSuccess('openai');

    const health = registry.get('openai');
    expect(health.consecutiveFailures).toBe(0);
    expect(health.healthy).toBe(true);
    expect(health.lastSuccessAt).toBe(1300);
  });

  it('recordDrift increments driftEvents AND consecutiveFailures', () => {
    const { registry, tick } = makeRegistry();

    registry.recordDrift('openai', 'schema changed');
    tick(100);
    registry.recordDrift('openai', 'fields removed');

    const health = registry.get('openai');
    expect(health.driftEvents).toBe(2);
    expect(health.consecutiveFailures).toBe(2);
    expect(health.lastFailureAt).toBe(1100);
    expect(health.healthy).toBe(false);
  });

  it('setKillSwitch(true) makes healthy false even with 0 failures', () => {
    const { registry } = makeRegistry();

    registry.setKillSwitch('openai', true);

    const health = registry.get('openai');
    expect(health.killSwitchDisabled).toBe(true);
    expect(health.consecutiveFailures).toBe(0);
    expect(health.healthy).toBe(false);
  });

  it('setKillSwitch(false) restores healthy when no failures', () => {
    const { registry } = makeRegistry();

    registry.setKillSwitch('openai', true);
    expect(registry.get('openai').healthy).toBe(false);

    registry.setKillSwitch('openai', false);
    expect(registry.get('openai').healthy).toBe(true);
  });

  it('per-key isolation: GLM failures do not affect OpenAI', () => {
    const { registry } = makeRegistry();

    registry.recordFailure('glm');
    registry.recordFailure('glm');
    registry.recordFailure('glm');
    registry.recordDrift('glm', 'schema drift');
    registry.setKillSwitch('glm', true);

    const glm = registry.get('glm');
    expect(glm.consecutiveFailures).toBe(4);
    expect(glm.driftEvents).toBe(1);
    expect(glm.killSwitchDisabled).toBe(true);
    expect(glm.healthy).toBe(false);

    const openai = registry.get('openai');
    expect(openai.consecutiveFailures).toBe(0);
    expect(openai.driftEvents).toBe(0);
    expect(openai.killSwitchDisabled).toBe(false);
    expect(openai.healthy).toBe(true);
  });

  it('snapshot returns all registered collectors', () => {
    const { registry } = makeRegistry();

    registry.recordSuccess('openai');
    registry.recordFailure('glm');
    registry.recordDrift('anthropic', 'drift');

    const snap = registry.snapshot();
    expect(Object.keys(snap).sort()).toEqual(['anthropic', 'glm', 'openai']);
    expect(snap['openai'].healthy).toBe(true);
    expect(snap['glm'].healthy).toBe(false);
    expect(snap['anthropic'].driftEvents).toBe(1);
  });

  it('snapshot returns empty object when no keys registered', () => {
    const { registry } = makeRegistry();
    expect(registry.snapshot()).toEqual({});
  });

  it('recordSuccess sets lastSuccessAt to current time', () => {
    const { registry, setTime } = makeRegistry();
    setTime(5000);
    registry.recordSuccess('openai');
    expect(registry.get('openai').lastSuccessAt).toBe(5000);
  });

  it('recordFailure sets lastFailureAt to current time', () => {
    const { registry, setTime } = makeRegistry();
    setTime(7000);
    registry.recordFailure('openai');
    expect(registry.get('openai').lastFailureAt).toBe(7000);
  });
});

describe('buildHealthReport', () => {
  it('returns all collectors with a generatedAt timestamp', () => {
    let time = 1000;
    const registry = createHealthRegistry({ now: () => time });

    registry.recordSuccess('openai');
    time = 2000;
    registry.recordFailure('glm');
    time = 3000;

    const report = buildHealthReport(registry);

    expect(report.generatedAt).toBe(3000);
    expect(report.collectors).toHaveLength(2);

    const keys = report.collectors.map((c: CollectorHealth) => c.key).sort();
    expect(keys).toEqual(['glm', 'openai']);

    const openai = report.collectors.find((c: CollectorHealth) => c.key === 'openai');
    expect(openai?.healthy).toBe(true);

    const glm = report.collectors.find((c: CollectorHealth) => c.key === 'glm');
    expect(glm?.healthy).toBe(false);
    expect(glm?.consecutiveFailures).toBe(1);
  });

  it('returns empty collectors array when registry is empty', () => {
    let time = 5000;
    const registry = createHealthRegistry({ now: () => time });

    const report = buildHealthReport(registry);
    expect(report.collectors).toEqual([]);
    expect(report.generatedAt).toBe(5000);
  });
});
