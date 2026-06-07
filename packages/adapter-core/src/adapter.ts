import { NormalizedMetric } from 'shared-schema';

export type AdapterTier = NormalizedMetric['tier'];
export type AdapterRuntime = NormalizedMetric['source'];

export interface AdapterCredentialsAccessor {
  get(key: string): Promise<string | undefined>;
}

export interface AdapterPollGovernor {
  isKillSwitchEnabled(key: string): boolean;
}

export interface AdapterLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface AdapterDriftEvent {
  adapterId: string;
  killSwitchKey: string;
  raw: unknown;
  error: unknown;
  recoveredMetrics: NormalizedMetric[];
}

export interface AdapterContext {
  credentials: AdapterCredentialsAccessor;
  pollGovernor: AdapterPollGovernor;
  logger: AdapterLogger;
  emitDrift(event: AdapterDriftEvent): void;
}

export interface ProviderAdapter {
  id: string;
  tier: AdapterTier;
  runtime: AdapterRuntime;
  killSwitchKey: string;
  fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]>;
  parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[];
}

export function defineAdapter<TAdapter extends ProviderAdapter>(
  adapter: TAdapter,
): TAdapter {
  return adapter;
}

export interface MockPollState {
  raw: unknown;
  calls: number;
  lastGood?: NormalizedMetric[];
}

export interface MockAdapterOptions {
  id?: string;
  tier?: AdapterTier;
  runtime?: AdapterRuntime;
  killSwitchKey?: string;
  initialMetrics?: NormalizedMetric[];
  state?: MockPollState;
  poll?: (ctx: AdapterContext, state: MockPollState) => Promise<unknown>;
}

export class MockAdapter implements ProviderAdapter {
  readonly id: string;
  readonly tier: AdapterTier;
  readonly runtime: AdapterRuntime;
  readonly killSwitchKey: string;

  private readonly state: MockPollState;
  private readonly poll: (
    ctx: AdapterContext,
    state: MockPollState,
  ) => Promise<unknown>;

  constructor(options: MockAdapterOptions = {}) {
    this.id = options.id ?? 'mock';
    this.tier = options.tier ?? 'official';
    this.runtime = options.runtime ?? 'server';
    this.killSwitchKey = options.killSwitchKey ?? 'adapter.mock.disabled';

    const initialMetrics = options.initialMetrics ?? [];
    this.state = options.state ?? {
      raw: initialMetrics,
      calls: 0,
      lastGood: initialMetrics,
    };
    this.poll =
      options.poll ??
      (async (_ctx, state) => {
        return state.raw;
      });
  }

  async fetchUsage(ctx: AdapterContext): Promise<NormalizedMetric[]> {
    if (ctx.pollGovernor.isKillSwitchEnabled(this.killSwitchKey)) {
      ctx.logger.warn('adapter kill switch enabled', {
        adapterId: this.id,
        killSwitchKey: this.killSwitchKey,
      });
      return this.markStale(this.state.lastGood ?? []);
    }

    this.state.calls += 1;
    const raw = await this.poll(ctx, this.state);

    return this.parse(raw, ctx);
  }

  parse(raw: unknown, ctx?: AdapterContext): NormalizedMetric[] {
    try {
      const metrics = NormalizedMetric.array().parse(raw);
      this.state.raw = raw;
      this.state.lastGood = metrics;

      return metrics;
    } catch (error: unknown) {
      const recoveredMetrics = this.markStale(this.state.lastGood ?? []);
      this.state.lastGood = recoveredMetrics;

      ctx?.logger.warn('adapter parse drift detected', {
        adapterId: this.id,
        killSwitchKey: this.killSwitchKey,
      });
      ctx?.emitDrift({
        adapterId: this.id,
        killSwitchKey: this.killSwitchKey,
        raw,
        error,
        recoveredMetrics,
      });

      return recoveredMetrics;
    }
  }

  private markStale(metrics: NormalizedMetric[]): NormalizedMetric[] {
    return metrics.map((metric) => ({ ...metric, isStale: true }));
  }
}
