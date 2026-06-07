import type { NormalizedMetric } from 'shared-schema';

import { AccountCard } from './AccountCard';
import type { DashboardAccount } from './Dashboard';

export interface UsageViewProps {
  accounts: DashboardAccount[];
  now: number;
}

function isSubscriptionTier(tier: NormalizedMetric['tier']): boolean {
  return tier === 'undocumented' || tier === 'disallowed';
}

function groupByProvider(
  accounts: DashboardAccount[],
): Map<string, { providerLabel: string; items: DashboardAccount[] }> {
  const grouped = new Map<string, { providerLabel: string; items: DashboardAccount[] }>();
  for (const account of accounts) {
    const existing = grouped.get(account.provider);
    if (existing) {
      existing.items.push(account);
    } else {
      grouped.set(account.provider, { providerLabel: account.providerLabel, items: [account] });
    }
  }
  return grouped;
}

function ProviderGroupSection({
  provider,
  providerLabel,
  items,
  now,
}: {
  provider: string;
  providerLabel: string;
  items: DashboardAccount[];
  now: number;
}) {
  return (
    <section data-provider-group={provider}>
      <h2>{providerLabel}</h2>
      {items.map((account) => (
        <AccountCard
          key={account.accountId}
          providerLabel={account.providerLabel}
          accountLabel={account.accountLabel}
          provider={account.provider}
          metrics={account.metrics}
          now={now}
        />
      ))}
    </section>
  );
}

export function UsageView({ accounts, now }: UsageViewProps) {
  if (accounts.length === 0) {
    return (
      <div role="status">
        <p>No usage data yet.</p>
      </div>
    );
  }

  // Split each account's metrics into subscription vs official,
  // producing virtual accounts with only the tier-appropriate subset.
  const subscriptionAccounts: DashboardAccount[] = [];
  const officialAccounts: DashboardAccount[] = [];

  for (const account of accounts) {
    const subscriptionMetrics = account.metrics.filter((m) => isSubscriptionTier(m.tier));
    const officialMetrics = account.metrics.filter((m) => m.tier === 'official');

    if (subscriptionMetrics.length > 0) {
      subscriptionAccounts.push({ ...account, metrics: subscriptionMetrics });
    }
    if (officialMetrics.length > 0) {
      officialAccounts.push({ ...account, metrics: officialMetrics });
    }
  }

  const subscriptionGroups = groupByProvider(subscriptionAccounts);
  const officialGroups = groupByProvider(officialAccounts);

  return (
    <div>
      {subscriptionAccounts.length > 0 && (
        <div data-section="subscription">
          <h1>Subscription usage</h1>
          {Array.from(subscriptionGroups.entries()).map(([provider, group]) => (
            <ProviderGroupSection
              key={provider}
              provider={provider}
              providerLabel={group.providerLabel}
              items={group.items}
              now={now}
            />
          ))}
        </div>
      )}

      {officialAccounts.length > 0 && (
        <details data-section="api-keys">
          <summary>API key usage</summary>
          {Array.from(officialGroups.entries()).map(([provider, group]) => (
            <ProviderGroupSection
              key={provider}
              provider={provider}
              providerLabel={group.providerLabel}
              items={group.items}
              now={now}
            />
          ))}
        </details>
      )}
    </div>
  );
}
