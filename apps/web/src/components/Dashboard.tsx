import type { NormalizedMetric } from 'shared-schema';

import { AccountCard } from './AccountCard';

export interface DashboardAccount {
  provider: string;
  providerLabel: string;
  accountId: string;
  accountLabel: string;
  metrics: NormalizedMetric[];
}

export interface DashboardProps {
  accounts: DashboardAccount[];
  now: number;
}

export function Dashboard({ accounts, now }: DashboardProps) {
  if (accounts.length === 0) {
    return (
      <div role="status">
        <p>No usage data yet. Connect an AI provider account to start tracking usage.</p>
      </div>
    );
  }

  const grouped = new Map<string, { providerLabel: string; items: DashboardAccount[] }>();
  for (const account of accounts) {
    const existing = grouped.get(account.provider);
    if (existing) {
      existing.items.push(account);
    } else {
      grouped.set(account.provider, { providerLabel: account.providerLabel, items: [account] });
    }
  }

  return (
    <div>
      {Array.from(grouped.entries()).map(([provider, group]) => (
        <section key={provider} data-provider-group={provider}>
          <h2>{group.providerLabel}</h2>
          {group.items.map((account) => (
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
      ))}
    </div>
  );
}
