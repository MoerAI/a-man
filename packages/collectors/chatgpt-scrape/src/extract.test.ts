import { describe, expect, it } from 'vitest';
import { NormalizedMetric } from 'shared-schema';
import { containsSecretShape } from 'secret-guard';

import {
  chatgptScrapeCollector,
  extractChatGptUsage,
  type ChatGptScrapeInput,
  type ChatGptScrapeResult,
} from './extract';
import {
  DOM_WITH_SECRET_V1,
  LEAKED_JWT_SENTINEL,
  LEAKED_TOKEN_SENTINEL,
  LIMIT_REACHED_V1,
  MESSAGE_CONTENT_SENTINEL,
  MESSAGE_CONTENT_V1,
  NO_BANNER_V1,
  PERCENT_USAGE_V1,
  RELATIVE_RESET_V1,
  UNKNOWN_BANNER_V1,
} from './fixtures';

const NOW_ISO = '2026-06-05T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const ACCOUNT_ID = 'acct_chatgpt_1';

function fixedNow(): number {
  return NOW_MS;
}

function baseInput(overrides: Partial<ChatGptScrapeInput> = {}): ChatGptScrapeInput {
  return {
    html: NO_BANNER_V1,
    accountId: ACCOUNT_ID,
    now: fixedNow,
    ...overrides,
  };
}

function seedMetric(overrides: Partial<NormalizedMetric> = {}): NormalizedMetric {
  return {
    provider: 'chatgpt',
    accountId: ACCOUNT_ID,
    metricType: 'utilization_pct',
    tier: 'disallowed',
    unit: 'percent',
    value: 42,
    lastCheckedAt: '2026-06-05T09:00:00.000Z',
    isStale: false,
    source: 'extension',
    confidence: 'low',
    ...overrides,
  } as NormalizedMetric;
}

describe('chatgptScrapeCollector identity', () => {
  it('declares the disallowed extension-tier collector metadata', () => {
    expect(chatgptScrapeCollector.id).toBe('chatgpt-scrape');
    expect(chatgptScrapeCollector.provider).toBe('chatgpt');
    expect(chatgptScrapeCollector.tier).toBe('disallowed');
    expect(chatgptScrapeCollector.runtime).toBe('extension');
    expect(chatgptScrapeCollector.killSwitchKey).toBe('collector.chatgpt.disabled');
    expect(chatgptScrapeCollector.extract).toBe(extractChatGptUsage);
  });
});

describe('extractChatGptUsage limit-reached banner', () => {
  it('emits a single disallowed/extension utilization_pct=100 metric with parsed resetAt', () => {
    const result = extractChatGptUsage(baseInput({ html: LIMIT_REACHED_V1 }));

    expect(result.isStale).toBe(false);
    expect(result.matched).toBe(true);
    expect(result.metrics).toEqual([
      {
        provider: 'chatgpt',
        accountId: ACCOUNT_ID,
        metricType: 'utilization_pct',
        tier: 'disallowed',
        unit: 'percent',
        value: 100,
        resetAt: '2026-06-05T15:00:00.000Z',
        lastCheckedAt: NOW_ISO,
        isStale: false,
        source: 'extension',
        confidence: 'low',
      },
    ]);
    expect(() => NormalizedMetric.array().parse(result.metrics)).not.toThrow();
  });

  it('extracts an explicit usage percentage when the banner states one', () => {
    const result = extractChatGptUsage(baseInput({ html: PERCENT_USAGE_V1 }));

    expect(result.matched).toBe(true);
    expect(result.isStale).toBe(false);
    expect(result.metrics).toHaveLength(1);
    expect(result.metrics[0]).toMatchObject({
      metricType: 'utilization_pct',
      value: 80,
      tier: 'disallowed',
      source: 'extension',
      confidence: 'low',
    });
  });

  it('normalizes a relative reset hint ("in 45 minutes") into resetAt', () => {
    const result = extractChatGptUsage(baseInput({ html: RELATIVE_RESET_V1 }));

    expect(result.matched).toBe(true);
    expect(result.metrics[0].value).toBe(100);
    expect(result.metrics[0].resetAt).toBe('2026-06-05T10:45:00.000Z');
  });
});

describe('extractChatGptUsage graceful degradation (no throw)', () => {
  it('degrades to isStale with no metric when no banner is present', () => {
    const result: ChatGptScrapeResult = extractChatGptUsage(
      baseInput({ html: NO_BANNER_V1 }),
    );

    expect(result.isStale).toBe(true);
    expect(result.matched).toBe(false);
    expect(result.metrics).toEqual([]);
    expect(result.reason).toBeDefined();
  });

  it('degrades to isStale when the banner copy is unrecognized', () => {
    const result = extractChatGptUsage(baseInput({ html: UNKNOWN_BANNER_V1 }));

    expect(result.isStale).toBe(true);
    expect(result.matched).toBe(false);
    expect(result.metrics).toEqual([]);
  });

  it('returns stale last-good (never throwing) on unknown DOM when seeded', () => {
    const result = extractChatGptUsage(
      baseInput({ html: NO_BANNER_V1, lastGood: [seedMetric()] }),
    );

    expect(result.isStale).toBe(true);
    expect(result.matched).toBe(false);
    expect(result.metrics).toEqual([{ ...seedMetric(), isStale: true }]);
  });

  it('degrades on empty/garbage input without throwing', () => {
    expect(() => extractChatGptUsage(baseInput({ html: '' }))).not.toThrow();
    expect(extractChatGptUsage(baseInput({ html: '' })).isStale).toBe(true);
    expect(
      extractChatGptUsage(baseInput({ html: '<<<not really html>>>' })).isStale,
    ).toBe(true);
  });
});

describe('extractChatGptUsage no message-content leakage', () => {
  it('never copies conversation text into the emitted metric', () => {
    const result = extractChatGptUsage(baseInput({ html: MESSAGE_CONTENT_V1 }));

    expect(result.matched).toBe(true);
    const serialized = JSON.stringify(result.metrics);
    expect(serialized).not.toContain(MESSAGE_CONTENT_SENTINEL);
  });
});

describe('extractChatGptUsage secret-guard (no raw cookie/token egress)', () => {
  it('emits output that passes the secret-shape guard even when DOM holds secrets', () => {
    const result = extractChatGptUsage(baseInput({ html: DOM_WITH_SECRET_V1 }));

    expect(result.matched).toBe(true);
    const scan = containsSecretShape(result.metrics);
    expect(scan.found).toBe(false);

    const serialized = JSON.stringify(result.metrics);
    expect(serialized).not.toContain(LEAKED_TOKEN_SENTINEL);
    expect(serialized).not.toContain(LEAKED_JWT_SENTINEL);
  });
});
