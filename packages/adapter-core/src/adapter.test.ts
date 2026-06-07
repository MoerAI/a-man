import { describe, expect, it, vi } from 'vitest';
import { NormalizedMetric } from 'shared-schema';

import {
  MockAdapter,
  type AdapterContext,
  type MockPollState,
  defineAdapter,
} from './adapter';

const validMetric: NormalizedMetric = {
  provider: 'mock-provider',
  accountId: 'account_123',
  metricType: 'tokens',
  tier: 'official',
  unit: 'tokens',
  value: 42,
  lastCheckedAt: '2026-06-05T10:00:00.000Z',
  isStale: false,
  source: 'server',
  confidence: 'high',
};

function createContext(disabled = false): AdapterContext {
  return {
    credentials: {
      get: vi.fn(async () => 'mock-secret'),
    },
    pollGovernor: {
      isKillSwitchEnabled: vi.fn(() => disabled),
    },
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    emitDrift: vi.fn(),
  };
}

describe('ProviderAdapter contract', () => {
  it('defineAdapter preserves strict typed adapter fields', async () => {
    const adapter = defineAdapter({
      id: 'strict-mock',
      tier: 'official',
      runtime: 'server',
      killSwitchKey: 'adapter.strict-mock.disabled',
      fetchUsage: async (_ctx: AdapterContext) => [validMetric],
      parse: (raw) => NormalizedMetric.array().parse(raw),
    });

    expect(adapter.id).toBe('strict-mock');
    expect(adapter.tier).toBe('official');
    expect(adapter.runtime).toBe('server');
    expect(adapter.killSwitchKey).toBe('adapter.strict-mock.disabled');
    expect(await adapter.fetchUsage(createContext())).toEqual([validMetric]);
  });
});

describe('MockAdapter drift firewall', () => {
  it('fetches valid usage and stores last-good metrics', async () => {
    const poll = vi.fn(async () => [validMetric]);
    const adapter = new MockAdapter({ poll });

    const metrics = await adapter.fetchUsage(createContext());

    expect(poll).toHaveBeenCalledTimes(1);
    expect(metrics).toEqual([validMetric]);
    expect(NormalizedMetric.array().parse(metrics)).toEqual(metrics);
  });

  it('returns stale last-good metrics and emits drift when parse receives garbage', () => {
    const context = createContext();
    const adapter = new MockAdapter({ initialMetrics: [validMetric] });

    const drifted = adapter.parse({ not: 'a metric array' }, context);

    expect(drifted).toEqual([{ ...validMetric, isStale: true }]);
    expect(context.emitDrift).toHaveBeenCalledTimes(1);
    expect(context.emitDrift).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: 'mock',
        killSwitchKey: 'adapter.mock.disabled',
        raw: { not: 'a metric array' },
      }),
    );
  });

  it('kill switch short-circuits polling and returns disabled stale state', async () => {
    const poll = vi.fn(async () => [validMetric]);
    const adapter = new MockAdapter({ initialMetrics: [validMetric], poll });
    const context = createContext(true);

    const metrics = await adapter.fetchUsage(context);

    expect(poll).not.toHaveBeenCalled();
    expect(metrics).toEqual([{ ...validMetric, isStale: true }]);
    expect(context.pollGovernor.isKillSwitchEnabled).toHaveBeenCalledWith(
      'adapter.mock.disabled',
    );
  });

  it('exposes MockPollState for deterministic tests', async () => {
    const state: MockPollState = {
      raw: [validMetric],
      calls: 0,
    };
    const adapter = new MockAdapter({ state });

    await adapter.fetchUsage(createContext());

    expect(state.calls).toBe(1);
    expect(state.lastGood).toEqual([validMetric]);
  });
});
