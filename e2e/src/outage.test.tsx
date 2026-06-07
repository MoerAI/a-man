/**
 * Partial outage E2E test (EC4).
 *
 * Simulates one account with an expired login (collector returns stale metrics)
 * while the other accounts return fresh data. Asserts that the stale account's
 * card renders with data-stale="true" while fresh accounts render normally.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { createClaudeWebCollector } from 'collector-claude-web';
import { createChatGptWebCollector } from 'collector-chatgpt-web';
import { UsageView } from 'web/components';

import {
  buildPushBatch,
  CHATGPT_ACCOUNT_1,
  CHATGPT_ACCOUNT_2,
  CLAUDE_ACCOUNT,
  createE2EHarness,
  FIXED_NOW_MS,
  snapshotsToDashboardAccounts,
  type E2EHarness,
} from './harness';

/* ------------------------------------------------------------------ */
/*  Fixtures                                                           */
/* ------------------------------------------------------------------ */

const CLAUDE_FRESH_RAW = {
  utilization: {
    five_hour: {
      utilization_pct: 60,
      reset_at: new Date(FIXED_NOW_MS + 3 * 60 * 60 * 1000).toISOString(),
    },
    seven_day: {
      utilization_pct: 25,
      reset_at: new Date(FIXED_NOW_MS + 5 * 24 * 60 * 60 * 1000).toISOString(),
    },
  },
};

const CHATGPT_FRESH_RAW = [
  {
    endpoint: 'codex' as const,
    body: {
      codex: {
        used: 100,
        limit: 500,
        reset_at: new Date(FIXED_NOW_MS + 4 * 60 * 60 * 1000).toISOString(),
      },
    },
  },
  {
    endpoint: 'plus' as const,
    body: {
      plan: {
        used: 50,
        limit: 200,
        reset_at: new Date(FIXED_NOW_MS + 6 * 60 * 60 * 1000).toISOString(),
      },
    },
  },
];

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('Partial outage: stale account renders stale while others render fresh', () => {
  let harness: E2EHarness;

  it('collects fresh data for Claude and ChatGPT-1, stale for ChatGPT-2', async () => {
    harness = createE2EHarness();

    // Claude: fresh
    const claudeCollector = createClaudeWebCollector({
      accountId: CLAUDE_ACCOUNT.accountId,
      now: () => FIXED_NOW_MS,
    });
    const claudeMetrics = claudeCollector.parse(CLAUDE_FRESH_RAW);
    expect(claudeMetrics.every((m) => !m.isStale)).toBe(true);

    // ChatGPT-1: fresh
    const chatgpt1Collector = createChatGptWebCollector({
      accountId: CHATGPT_ACCOUNT_1.accountId,
      now: () => FIXED_NOW_MS,
    });
    const chatgpt1Result = chatgpt1Collector.parse(CHATGPT_FRESH_RAW);
    const chatgpt1Metrics = [...chatgpt1Result.metrics];
    expect(chatgpt1Metrics.every((m) => !m.isStale)).toBe(true);

    // ChatGPT-2: simulates expired login → stale metrics
    // First seed the collector with initial last-good data, then parse invalid
    // data to trigger drift → returns stale last-good
    const chatgpt2Collector = createChatGptWebCollector({
      accountId: CHATGPT_ACCOUNT_2.accountId,
      now: () => FIXED_NOW_MS,
      initialLastGood: chatgpt1Metrics.map((m) => ({
        ...m,
        accountId: CHATGPT_ACCOUNT_2.accountId,
      })),
    });
    // Parse garbage → triggers drift → stale last-good
    const chatgpt2Result = chatgpt2Collector.parse('not-valid-json');
    const chatgpt2Metrics = [...chatgpt2Result.metrics];
    expect(chatgpt2Metrics.length).toBeGreaterThan(0);
    expect(chatgpt2Metrics.every((m) => m.isStale)).toBe(true);

    // Push all through ingestion
    const r1 = await harness.pushFetch(buildPushBatch(CLAUDE_ACCOUNT, claudeMetrics));
    expect(r1.ok).toBe(true);

    const r2 = await harness.pushFetch(buildPushBatch(CHATGPT_ACCOUNT_1, chatgpt1Metrics));
    expect(r2.ok).toBe(true);

    const r3 = await harness.pushFetch(buildPushBatch(CHATGPT_ACCOUNT_2, chatgpt2Metrics));
    expect(r3.ok).toBe(true);
  });

  it('renders stale account with data-stale="true", fresh accounts with data-stale="false"', () => {
    const accounts = snapshotsToDashboardAccounts(harness.store);
    expect(accounts).toHaveLength(3);

    const { container } = render(<UsageView accounts={accounts} now={FIXED_NOW_MS} />);

    // Find all metric blocks with stale markers via container (avoids no-undef on document)
    const staleBlocks = container.querySelectorAll('[data-stale="true"]');
    const freshBlocks = container.querySelectorAll('[data-stale="false"]');

    // ChatGPT-2 should have stale blocks
    expect(staleBlocks.length).toBeGreaterThan(0);
    // Claude and ChatGPT-1 should have fresh blocks
    expect(freshBlocks.length).toBeGreaterThan(0);

    // Verify "Stale" text appears (from AccountCard's stale indicator)
    const staleIndicators = screen.getAllByText('Stale');
    expect(staleIndicators.length).toBeGreaterThan(0);

    // Verify all 3 accounts have progressbars (1 per account after dedup)
    const progressBars = screen.getAllByRole('progressbar');
    expect(progressBars.length).toBe(3);
  });
});
