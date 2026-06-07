import type { NormalizedMetric } from 'shared-schema';

import { clampPercent, formatCountdown, tierBadge } from './format';

export interface AccountCardProps {
  providerLabel: string;
  accountLabel: string;
  provider: string;
  metrics: NormalizedMetric[];
  now: number;
}

function MetricBlock({ metric, now }: { metric: NormalizedMetric; now: number }) {
  const badge = tierBadge(metric.tier);

  return (
    <div data-tier={metric.tier} data-stale={metric.isStale ? 'true' : 'false'}>
      {metric.metricType === 'utilization_pct' ? (
        <div
          role="progressbar"
          aria-valuenow={clampPercent(metric.value)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`${metric.provider} utilization`}
        >
          <div style={{ width: `${clampPercent(metric.value)}%` }} />
        </div>
      ) : (
        <div>
          <span>{metric.value}</span>{' '}
          <span>{metric.unit}</span>
        </div>
      )}

      <span>{formatCountdown(metric.resetAt, now)}</span>

      <span>{badge.label}</span>

      {metric.isStale && <span>Stale</span>}
    </div>
  );
}

export function AccountCard({ providerLabel, accountLabel, provider, metrics, now }: AccountCardProps) {
  return (
    <div data-provider={provider}>
      <h3>{providerLabel}</h3>
      <p>{accountLabel}</p>
      {metrics.map((metric, i) => (
        <MetricBlock key={i} metric={metric} now={now} />
      ))}
    </div>
  );
}
