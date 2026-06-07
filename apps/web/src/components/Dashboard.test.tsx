import { render, screen, within } from '@testing-library/react';
import type { NormalizedMetric } from 'shared-schema';
import { describe, expect, it } from 'vitest';

import { AccountCard } from './AccountCard';
import { Dashboard } from './Dashboard';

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
}

function makeMetric(overrides: MetricOverrides): NormalizedMetric {
  const base = {
    provider: overrides.provider ?? 'openai',
    accountId: overrides.accountId ?? 'acct_1',
    lastCheckedAt: LAST_CHECKED,
    isStale: overrides.isStale ?? false,
    source: 'server' as const,
    confidence: 'high' as const,
    tier: overrides.tier ?? 'official' as const,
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

describe('AccountCard', () => {
  it('renders a progressbar with clamped aria-valuenow for utilization_pct', () => {
    const metrics = [makeMetric({ metricType: 'utilization_pct', value: 72 })];
    render(
      <AccountCard
        providerLabel="OpenAI"
        accountLabel="Main"
        provider="openai"
        metrics={metrics}
        now={NOW}
      />,
    );

    const bar = screen.getByRole('progressbar');
    expect(bar).toBeDefined();
    expect(bar.getAttribute('aria-valuenow')).toBe('72');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
  });

  it('clamps utilization_pct above 100', () => {
    const metrics = [makeMetric({ metricType: 'utilization_pct', value: 150 })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
  });

  it('renders countdown text from a fixed now', () => {
    const metrics = [makeMetric({ metricType: 'tokens', resetAt: '2026-06-05T12:14:00.000Z' })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(screen.getByText('2h 14m')).toBeDefined();
  });

  it('renders tokens value and unit', () => {
    const metrics = [makeMetric({ metricType: 'tokens', value: 5000 })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(screen.getByText('5000')).toBeDefined();
    expect(screen.getByText('tokens')).toBeDefined();
  });

  it('renders requests value and unit', () => {
    const metrics = [makeMetric({ metricType: 'requests', value: 42 })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(screen.getByText('42')).toBeDefined();
    expect(screen.getByText('requests')).toBeDefined();
  });

  it('renders balance_usd value and unit', () => {
    const metrics = [makeMetric({ metricType: 'balance_usd', value: 12.5 })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(screen.getByText('12.5')).toBeDefined();
    expect(screen.getByText('usd')).toBeDefined();
  });

  it('shows Official badge for official tier', () => {
    const metrics = [makeMetric({ metricType: 'tokens', tier: 'official' })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(screen.getByText('Official')).toBeDefined();
  });

  it('shows Best-effort badge and visible text for undocumented tier', () => {
    const metrics = [makeMetric({ metricType: 'tokens', tier: 'undocumented' })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(screen.getByText('Best-effort')).toBeDefined();
  });

  it('shows Best-effort (unofficial) badge for disallowed tier', () => {
    const metrics = [makeMetric({ metricType: 'tokens', tier: 'disallowed' })];
    render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(screen.getByText('Best-effort (unofficial)')).toBeDefined();
  });

  it('shows stale indicator when isStale is true', () => {
    const metrics = [makeMetric({ metricType: 'tokens', isStale: true })];
    const { container } = render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    const staleEl = container.querySelector('[data-stale="true"]');
    expect(staleEl).not.toBeNull();
    expect(screen.getByText('Stale')).toBeDefined();
  });

  it('does not show stale indicator when isStale is false', () => {
    const metrics = [makeMetric({ metricType: 'tokens', isStale: false })];
    const { container } = render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    const staleEl = container.querySelector('[data-stale="true"]');
    expect(staleEl).toBeNull();
  });

  it('sets data-provider on root element', () => {
    const metrics = [makeMetric({ metricType: 'tokens' })];
    const { container } = render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(container.querySelector('[data-provider="openai"]')).not.toBeNull();
  });

  it('sets data-tier on metric blocks', () => {
    const metrics = [makeMetric({ metricType: 'tokens', tier: 'undocumented' })];
    const { container } = render(
      <AccountCard providerLabel="OpenAI" accountLabel="Main" provider="openai" metrics={metrics} now={NOW} />,
    );

    expect(container.querySelector('[data-tier="undocumented"]')).not.toBeNull();
  });
});

describe('Dashboard', () => {
  it('renders empty state when accounts is empty', () => {
    render(<Dashboard accounts={[]} now={NOW} />);

    const status = screen.getByRole('status');
    expect(status).toBeDefined();
    expect(status.textContent).toContain('No usage data yet');
  });

  it('groups cards by provider under section headers', () => {
    const accounts = [
      {
        provider: 'openai',
        providerLabel: 'OpenAI',
        accountId: 'acct_1',
        accountLabel: 'Main',
        metrics: [makeMetric({ metricType: 'tokens', provider: 'openai' })],
      },
      {
        provider: 'openai',
        providerLabel: 'OpenAI',
        accountId: 'acct_2',
        accountLabel: 'Secondary',
        metrics: [makeMetric({ metricType: 'requests', provider: 'openai', accountId: 'acct_2' })],
      },
      {
        provider: 'anthropic',
        providerLabel: 'Anthropic',
        accountId: 'acct_3',
        accountLabel: 'Claude',
        metrics: [makeMetric({ metricType: 'tokens', provider: 'anthropic', accountId: 'acct_3' })],
      },
    ];

    const { container } = render(<Dashboard accounts={accounts} now={NOW} />);

    const groups = container.querySelectorAll('[data-provider-group]');
    expect(groups.length).toBe(2);

    const openaiSection = groups[0];
    expect(openaiSection.getAttribute('data-provider-group')).toBe('openai');
    expect(within(openaiSection as unknown as ReturnType<typeof render>['container']).getByRole('heading', { level: 2 }).textContent).toBe('OpenAI');

    const anthropicSection = groups[1];
    expect(anthropicSection.getAttribute('data-provider-group')).toBe('anthropic');
    expect(within(anthropicSection as unknown as ReturnType<typeof render>['container']).getByRole('heading', { level: 2 }).textContent).toBe('Anthropic');
  });

  it('renders partial outage: one all-stale card + one fresh card both render', () => {
    const accounts = [
      {
        provider: 'openai',
        providerLabel: 'OpenAI',
        accountId: 'stale_acct',
        accountLabel: 'Stale Account',
        metrics: [
          makeMetric({ metricType: 'tokens', isStale: true, provider: 'openai', accountId: 'stale_acct' }),
          makeMetric({ metricType: 'requests', isStale: true, provider: 'openai', accountId: 'stale_acct' }),
        ],
      },
      {
        provider: 'openai',
        providerLabel: 'OpenAI',
        accountId: 'fresh_acct',
        accountLabel: 'Fresh Account',
        metrics: [
          makeMetric({ metricType: 'tokens', isStale: false, provider: 'openai', accountId: 'fresh_acct' }),
        ],
      },
    ];

    render(<Dashboard accounts={accounts} now={NOW} />);

    expect(screen.getByText('Stale Account')).toBeDefined();
    expect(screen.getByText('Fresh Account')).toBeDefined();

    // The stale card should have stale indicators
    const staleTexts = screen.getAllByText('Stale');
    expect(staleTexts.length).toBeGreaterThanOrEqual(2);
  });
});
