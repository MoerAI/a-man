import { render, screen } from '@testing-library/react';
import type { NormalizedMetric } from 'shared-schema';
import { describe, expect, it } from 'vitest';

import type { DashboardAccount } from './Dashboard';
import { UsageView } from './UsageView';

const NOW = Date.parse('2026-06-05T10:00:00.000Z');
const LAST_CHECKED = '2026-06-05T09:55:00.000Z';
const RESET_AT = '2026-06-05T12:14:00.000Z';

interface MetricOverrides {
  metricType: NormalizedMetric['metricType'];
  provider?: string;
  accountId?: string;
  tier?: NormalizedMetric['tier'];
  isStale?: boolean;
  resetAt?: string;
  value?: number;
  source?: NormalizedMetric['source'];
}

function makeMetric(overrides: MetricOverrides): NormalizedMetric {
  const base = {
    provider: overrides.provider ?? 'openai',
    accountId: overrides.accountId ?? 'acct_1',
    lastCheckedAt: LAST_CHECKED,
    isStale: overrides.isStale ?? false,
    source: overrides.source ?? 'server',
    confidence: 'high' as const,
    tier: overrides.tier ?? 'official',
    resetAt: overrides.resetAt ?? RESET_AT,
  };

  switch (overrides.metricType) {
    case 'utilization_pct':
      return { ...base, metricType: 'utilization_pct', unit: 'percent', value: overrides.value ?? 72 };
    case 'tokens':
      return { ...base, metricType: 'tokens', unit: 'tokens', value: overrides.value ?? 5000 };
    case 'requests':
      return { ...base, metricType: 'requests', unit: 'requests', value: overrides.value ?? 42 };
    case 'balance_usd':
      return { ...base, metricType: 'balance_usd', unit: 'usd', value: overrides.value ?? 12.5 };
  }
}

function makeAccount(overrides: {
  provider?: string;
  providerLabel?: string;
  accountId?: string;
  accountLabel?: string;
  metrics: NormalizedMetric[];
}): DashboardAccount {
  return {
    provider: overrides.provider ?? 'openai',
    providerLabel: overrides.providerLabel ?? 'OpenAI',
    accountId: overrides.accountId ?? 'acct_1',
    accountLabel: overrides.accountLabel ?? 'Main',
    metrics: overrides.metrics,
  };
}

describe('UsageView', () => {
  it('renders subscription section BEFORE api-keys section (primary-first)', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'utilization_pct', tier: 'undocumented', source: 'extension' }),
          makeMetric({ metricType: 'tokens', tier: 'official', source: 'server' }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const sections = container.querySelectorAll('[data-section]');
    expect(sections.length).toBe(2);
    expect(sections[0].getAttribute('data-section')).toBe('subscription');
    expect(sections[1].getAttribute('data-section')).toBe('api-keys');
  });

  it('renders subscription metrics in the primary section', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'utilization_pct', tier: 'undocumented', source: 'extension', value: 65 }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const subscriptionSection = container.querySelector('[data-section="subscription"]');
    expect(subscriptionSection).not.toBeNull();

    const bar = subscriptionSection!.querySelector('[role="progressbar"]');
    expect(bar).not.toBeNull();
    expect(bar!.getAttribute('aria-valuenow')).toBe('65');
  });

  it('renders official metrics inside the collapsible details element', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'tokens', tier: 'official', source: 'server', value: 8000 }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const apiKeysSection = container.querySelector('details[data-section="api-keys"]');
    expect(apiKeysSection).not.toBeNull();
    expect(apiKeysSection!.hasAttribute('open')).toBe(false);

    const valueSpan = apiKeysSection!.querySelector('[data-provider="openai"]');
    expect(valueSpan).not.toBeNull();
  });

  it('collapses the api-keys section by default (no open attribute)', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'tokens', tier: 'official', source: 'server' }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const details = container.querySelector('details[data-section="api-keys"]');
    expect(details).not.toBeNull();
    expect(details!.hasAttribute('open')).toBe(false);
  });

  it('renders 10 same-provider accounts all under one provider group', () => {
    const accounts: DashboardAccount[] = Array.from({ length: 10 }, (_, i) =>
      makeAccount({
        provider: 'gemini',
        providerLabel: 'Gemini',
        accountId: `gemini_acct_${i}`,
        accountLabel: `Gemini Account ${i}`,
        metrics: [
          makeMetric({
            metricType: 'utilization_pct',
            tier: 'undocumented',
            source: 'extension',
            provider: 'gemini',
            accountId: `gemini_acct_${i}`,
          }),
        ],
      }),
    );

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const subscriptionSection = container.querySelector('[data-section="subscription"]');
    expect(subscriptionSection).not.toBeNull();

    const providerGroups = subscriptionSection!.querySelectorAll('[data-provider-group="gemini"]');
    expect(providerGroups.length).toBe(1);

    const cards = providerGroups[0].querySelectorAll('[data-provider="gemini"]');
    expect(cards.length).toBe(10);
  });

  it('renders reset countdown text from a fixed now', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({
            metricType: 'tokens',
            tier: 'undocumented',
            source: 'cli',
            resetAt: '2026-06-05T12:14:00.000Z',
          }),
        ],
      }),
    ];

    render(<UsageView accounts={accounts} now={NOW} />);

    expect(screen.getByText('2h 14m')).toBeDefined();
  });

  it('shows stale badge on a stale account card', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'tokens', tier: 'undocumented', source: 'extension', isStale: true }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const staleEl = container.querySelector('[data-stale="true"]');
    expect(staleEl).not.toBeNull();
    expect(screen.getByText('Stale')).toBeDefined();
  });

  it('renders empty state when no accounts at all', () => {
    render(<UsageView accounts={[]} now={NOW} />);

    const status = screen.getByRole('status');
    expect(status).toBeDefined();
    expect(status.textContent).toContain('No usage data');
  });

  it('EC5: renders USD balance and utilization_pct as two distinct values, never summed', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'balance_usd', tier: 'official', source: 'server', value: 25.5 }),
          makeMetric({ metricType: 'utilization_pct', tier: 'official', source: 'server', value: 80 }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    // Both metrics render independently
    expect(screen.getByText('25.5')).toBeDefined();
    expect(screen.getByText('usd')).toBeDefined();

    const bar = container.querySelector('[role="progressbar"]');
    expect(bar).not.toBeNull();
    expect(bar!.getAttribute('aria-valuenow')).toBe('80');

    // No combined/summed total of 105.5 exists
    const allText = container.textContent ?? '';
    expect(allText).not.toContain('105.5');
  });

  it('renders partial outage: all-stale account alongside fresh account', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        accountId: 'stale_acct',
        accountLabel: 'Stale Account',
        metrics: [
          makeMetric({
            metricType: 'tokens',
            tier: 'undocumented',
            source: 'extension',
            isStale: true,
            accountId: 'stale_acct',
          }),
        ],
      }),
      makeAccount({
        accountId: 'fresh_acct',
        accountLabel: 'Fresh Account',
        metrics: [
          makeMetric({
            metricType: 'tokens',
            tier: 'undocumented',
            source: 'extension',
            isStale: false,
            accountId: 'fresh_acct',
          }),
        ],
      }),
    ];

    render(<UsageView accounts={accounts} now={NOW} />);

    expect(screen.getByText('Stale Account')).toBeDefined();
    expect(screen.getByText('Fresh Account')).toBeDefined();
  });

  it('shows only subscription section when account has no official metrics', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'utilization_pct', tier: 'undocumented', source: 'extension' }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const subscriptionSection = container.querySelector('[data-section="subscription"]');
    expect(subscriptionSection).not.toBeNull();

    const apiKeysSection = container.querySelector('[data-section="api-keys"]');
    expect(apiKeysSection).toBeNull();
  });

  it('shows only api-keys section when account has no subscription metrics', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'tokens', tier: 'official', source: 'server' }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const subscriptionSection = container.querySelector('[data-section="subscription"]');
    expect(subscriptionSection).toBeNull();

    const apiKeysSection = container.querySelector('[data-section="api-keys"]');
    expect(apiKeysSection).not.toBeNull();
  });

  it('splits one account with mixed tiers into both sections', () => {
    const accounts: DashboardAccount[] = [
      makeAccount({
        metrics: [
          makeMetric({ metricType: 'utilization_pct', tier: 'undocumented', source: 'extension', value: 50 }),
          makeMetric({ metricType: 'tokens', tier: 'official', source: 'server', value: 3000 }),
        ],
      }),
    ];

    const { container } = render(<UsageView accounts={accounts} now={NOW} />);

    const subscriptionSection = container.querySelector('[data-section="subscription"]');
    expect(subscriptionSection).not.toBeNull();
    const subBar = subscriptionSection!.querySelector('[role="progressbar"]');
    expect(subBar).not.toBeNull();
    expect(subBar!.getAttribute('aria-valuenow')).toBe('50');

    const apiKeysSection = container.querySelector('details[data-section="api-keys"]');
    expect(apiKeysSection).not.toBeNull();
    expect(apiKeysSection!.textContent).toContain('3000');
  });
});
