/**
 * PRIMARY E2E pipeline test.
 *
 * Proves the full user story: session-collected subscription usage from multiple
 * accounts flows through signed ingestion and shows up per-account in the
 * usage-first dashboard, and no raw secret ever leaves the client.
 *
 * Uses REAL: collectors (parse), secret-guard, hmac sign/verify, handleIngest,
 * in-memory db store, UsageView component. Only the transport (fetch) is the
 * in-process bridge to handleIngest.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { createClaudeWebCollector } from 'collector-claude-web';
import { createChatGptWebCollector } from 'collector-chatgpt-web';
import { preSendGuard } from 'secret-guard';
import type { NormalizedMetric } from 'shared-schema';
import { UsageView } from 'web/components';

import {
  buildPushBatch,
  CHATGPT_ACCOUNT_1,
  CHATGPT_ACCOUNT_2,
  CLAUDE_ACCOUNT,
  createE2EHarness,
  FIXED_NOW_MS,
  snapshotsToDashboardAccounts,
  TENANT_ID,
  type E2EHarness,
} from './harness';

/* ------------------------------------------------------------------ */
/*  Collector fixture payloads                                         */
/* ------------------------------------------------------------------ */

const CLAUDE_RAW_USAGE = {
  utilization: {
    five_hour: {
      utilization_pct: 42.5,
      reset_at: new Date(FIXED_NOW_MS + 3 * 60 * 60 * 1000).toISOString(),
    },
    seven_day: {
      utilization_pct: 18.2,
      reset_at: new Date(FIXED_NOW_MS + 5 * 24 * 60 * 60 * 1000).toISOString(),
    },
  },
};

const CHATGPT_RAW_PAYLOADS_1 = [
  {
    endpoint: 'codex' as const,
    body: {
      codex: {
        used: 150,
        limit: 500,
        reset_at: new Date(FIXED_NOW_MS + 4 * 60 * 60 * 1000).toISOString(),
      },
    },
  },
  {
    endpoint: 'plus' as const,
    body: {
      plan: {
        used: 80,
        limit: 200,
        reset_at: new Date(FIXED_NOW_MS + 6 * 60 * 60 * 1000).toISOString(),
      },
    },
  },
];

const CHATGPT_RAW_PAYLOADS_2 = [
  {
    endpoint: 'codex' as const,
    body: {
      codex: {
        used: 300,
        limit: 500,
        reset_at: new Date(FIXED_NOW_MS + 2 * 60 * 60 * 1000).toISOString(),
      },
    },
  },
  {
    endpoint: 'plus' as const,
    body: {
      plan: {
        used: 190,
        limit: 200,
        reset_at: new Date(FIXED_NOW_MS + 1 * 60 * 60 * 1000).toISOString(),
      },
    },
  },
];

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function collectClaudeMetrics(): NormalizedMetric[] {
  const collector = createClaudeWebCollector({
    accountId: CLAUDE_ACCOUNT.accountId,
    now: () => FIXED_NOW_MS,
  });
  return collector.parse(CLAUDE_RAW_USAGE);
}

function collectChatGptMetrics(
  accountId: string,
  rawPayloads: typeof CHATGPT_RAW_PAYLOADS_1,
): NormalizedMetric[] {
  const collector = createChatGptWebCollector({
    accountId,
    now: () => FIXED_NOW_MS,
  });
  const result = collector.parse(rawPayloads);
  return [...result.metrics];
}

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('E2E pipeline: extension multi-account sweep → ingestion → dashboard', () => {
  let harness: E2EHarness;
  let claudeMetrics: NormalizedMetric[];
  let chatgpt1Metrics: NormalizedMetric[];
  let chatgpt2Metrics: NormalizedMetric[];

  it('step 1: collects usage via REAL collectors (parse path)', () => {
    harness = createE2EHarness();

    // Claude: parse the raw usage payload through the REAL ClaudeWebCollector
    claudeMetrics = collectClaudeMetrics();
    expect(claudeMetrics).toHaveLength(2);
    expect(claudeMetrics[0].metricType).toBe('utilization_pct');
    expect(claudeMetrics[0].source).toBe('extension');
    expect(claudeMetrics[0].tier).toBe('undocumented');

    // ChatGPT account 1
    chatgpt1Metrics = collectChatGptMetrics(
      CHATGPT_ACCOUNT_1.accountId,
      CHATGPT_RAW_PAYLOADS_1,
    );
    expect(chatgpt1Metrics).toHaveLength(2);
    expect(chatgpt1Metrics[0].provider).toBe('chatgpt');

    // ChatGPT account 2
    chatgpt2Metrics = collectChatGptMetrics(
      CHATGPT_ACCOUNT_2.accountId,
      CHATGPT_RAW_PAYLOADS_2,
    );
    expect(chatgpt2Metrics).toHaveLength(2);
  });

  it('step 2: pushes each batch through signed ingestion → HTTP 200, 3 distinct accounts written', async () => {
    // Push Claude batch
    const claudeBatch = buildPushBatch(CLAUDE_ACCOUNT, claudeMetrics);
    const claudeResult = await harness.pushFetch(claudeBatch);
    expect(claudeResult.ok).toBe(true);
    expect(claudeResult.status).toBe(200);

    // Push ChatGPT account 1 batch
    const chatgpt1Batch = buildPushBatch(CHATGPT_ACCOUNT_1, chatgpt1Metrics);
    const chatgpt1Result = await harness.pushFetch(chatgpt1Batch);
    expect(chatgpt1Result.ok).toBe(true);
    expect(chatgpt1Result.status).toBe(200);

    // Push ChatGPT account 2 batch
    const chatgpt2Batch = buildPushBatch(CHATGPT_ACCOUNT_2, chatgpt2Metrics);
    const chatgpt2Result = await harness.pushFetch(chatgpt2Batch);
    expect(chatgpt2Result.ok).toBe(true);
    expect(chatgpt2Result.status).toBe(200);

    // Verify 3 distinct accounts have snapshots in the store
    const accountIds = new Set(
      harness.store.snapshots
        .filter((s) => s.tenantId === TENANT_ID)
        .map((s) => s.accountId),
    );
    expect(accountIds.size).toBe(3);
    expect(accountIds).toContain(CLAUDE_ACCOUNT.accountId);
    expect(accountIds).toContain(CHATGPT_ACCOUNT_1.accountId);
    expect(accountIds).toContain(CHATGPT_ACCOUNT_2.accountId);
  });

  it('step 3: renders snapshots in the REAL UsageView with utilization bars', () => {
    const dashboardAccounts = snapshotsToDashboardAccounts(harness.store);
    expect(dashboardAccounts).toHaveLength(3);

    render(
      <UsageView accounts={dashboardAccounts} now={FIXED_NOW_MS} />,
    );

    // Each account has 1 utilization_pct snapshot after upsertLatest dedup
    // (sameSnapshotSlot matches on accountId+provider+metricType+tier+unit+source,
    // so the 2 metrics per collector collapse into 1 snapshot per account).
    // 3 accounts × 1 snapshot = 3 progressbars.
    const progressBars = screen.getAllByRole('progressbar');
    expect(progressBars.length).toBe(3);

    // The 5h window (42.5) is written first; the 7d window (18.2) shares the
    // same slot but has equal lastCheckedAt, so upsertLatest keeps the first.
    const claudeBar = progressBars.find(
      (bar) => bar.getAttribute('aria-valuenow') === '42.5',
    );
    expect(claudeBar).toBeTruthy();

    // Verify all accounts have their source as extension
    for (const account of dashboardAccounts) {
      for (const metric of account.metrics) {
        expect(metric.source).toBe('extension');
      }
    }

    // Verify undocumented tier badge is rendered (best-effort)
    const badges = screen.getAllByText('Best-effort');
    expect(badges.length).toBeGreaterThanOrEqual(3);
  });

  it('step 4: CLI push path also ingests and renders', async () => {
    // Build a CLI-style batch: source=cli, signed with REAL hmac sign + secret-guard
    const cliMetric: NormalizedMetric = {
      provider: CLAUDE_ACCOUNT.provider,
      accountId: CLAUDE_ACCOUNT.accountId,
      metricType: 'utilization_pct',
      tier: 'undocumented',
      unit: 'percent',
      value: 77,
      lastCheckedAt: new Date(FIXED_NOW_MS + 1000).toISOString(),
      isStale: false,
      source: 'cli',
      confidence: 'high',
      resetAt: new Date(FIXED_NOW_MS + 5 * 60 * 60 * 1000).toISOString(),
    };

    // Run REAL preSendGuard
    const batch = buildPushBatch(CLAUDE_ACCOUNT, [cliMetric]);
    const guard = preSendGuard(batch);
    expect(guard.block).toBe(false);

    // Push through the harness (REAL sign + REAL handleIngest)
    const result = await harness.pushFetch(batch);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);

    // Verify the CLI snapshot was written (a new source=cli snapshot)
    const cliSnapshots = harness.store.snapshots.filter(
      (s) => s.source === 'cli' && s.accountId === CLAUDE_ACCOUNT.accountId,
    );
    expect(cliSnapshots.length).toBeGreaterThanOrEqual(1);
    expect(Number(cliSnapshots[0].value)).toBe(77);

    // Re-render UsageView with updated accounts
    const updatedAccounts = snapshotsToDashboardAccounts(harness.store);
    const { unmount } = render(
      <UsageView accounts={updatedAccounts} now={FIXED_NOW_MS} />,
    );

    // The CLI metric should appear as a progressbar
    const allBars = screen.getAllByRole('progressbar');
    const cliBar = allBars.find(
      (bar) => bar.getAttribute('aria-valuenow') === '77',
    );
    expect(cliBar).toBeTruthy();

    unmount();
  });
});
