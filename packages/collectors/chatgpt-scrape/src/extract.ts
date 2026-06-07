import { NormalizedMetric } from 'shared-schema';
import type { AdapterRuntime, AdapterTier } from 'adapter-core';

/**
 * ChatGPT Plus subscription caps have NO official API, so this collector is a
 * deliberately fragile, best-effort fallback (tier: `disallowed`) that reads the
 * limit-banner text out of the chatgpt.com DOM. It runs ONLY inside the browser
 * extension and is never imported by `apps/web` / server packages (enforced by
 * the Task 23 boundary test). It emits ONLY a derived `utilization_pct` number —
 * never message content, cookies, tokens, or DOM snapshots.
 */

const COLLECTOR_ID = 'chatgpt-scrape';
const PROVIDER = 'chatgpt';
const TIER: AdapterTier = 'disallowed';
const RUNTIME: AdapterRuntime = 'extension';
const KILL_SWITCH_KEY = 'collector.chatgpt.disabled';
const CONFIDENCE: NormalizedMetric['confidence'] = 'low';

/** Input for a single best-effort scrape pass. */
export interface ChatGptScrapeInput {
  /**
   * Raw page HTML. In the extension the caller passes
   * `document.documentElement.outerHTML`; tests pass static fixture HTML.
   */
  readonly html: string;
  /** Stable account identifier written onto the metric provenance. */
  readonly accountId: string;
  /** Provider label. Defaults to `chatgpt`. */
  readonly provider?: string;
  /** Deterministic clock for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Last-good metrics to fall back to (marked stale) when the DOM is unknown or
   * changed. Mirrors the adapter drift-firewall degradation shape.
   */
  readonly lastGood?: readonly NormalizedMetric[];
}

/** Result of a scrape pass. Never throws; degrades to `isStale` instead. */
export interface ChatGptScrapeResult {
  /** Emitted metrics. Empty (or stale last-good) when nothing was extracted. */
  readonly metrics: NormalizedMetric[];
  /** True when extraction failed / the DOM was unknown (degraded path). */
  readonly isStale: boolean;
  /** True when a known limit-banner signal was recognized. */
  readonly matched: boolean;
  /** Machine-readable degradation reason (for logging). Absent on success. */
  readonly reason?: string;
}

/** A few common HTML entities that appear in ChatGPT banner copy. */
const ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&#x27;': "'",
  '&rsquo;': "'",
  '&nbsp;': ' ',
};

function decodeEntities(input: string): string {
  return input.replace(
    /&(?:amp|lt|gt|quot|apos|#39|#x27|rsquo|nbsp);/g,
    (match) => ENTITY_MAP[match] ?? match,
  );
}

/**
 * Strip markup to visible text. Script/style blocks are dropped entirely so that
 * inline secrets inside `<script>` never reach the scanned text. Attribute values
 * (which may hold tokens) are also removed because whole tags are stripped.
 */
function htmlToText(html: string): string {
  if (typeof html !== 'string' || html.length === 0) {
    return '';
  }
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim();
}

/** Phrases that indicate the account has hit a usage cap (=> ~100% utilization). */
const LIMIT_INDICATORS: readonly RegExp[] = [
  /you'?ve\s+(?:reached|hit)\b/i,
  /reached\s+(?:your|the)\s+[^.]*\blimit\b/i,
  /usage\s+(?:cap|limit)/i,
  /message\s+limit/i,
  /limit\s+for\s+\w/i,
];

/** Explicit "N% of your limit/usage" style banners. */
const EXPLICIT_PERCENT: readonly RegExp[] = [
  /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:of\s+(?:your|the)\s+)?(?:usage|limit|cap|messages|quota)/i,
  /(?:used|using|usage|reached)\b[^%]{0,24}?(\d{1,3}(?:\.\d+)?)\s*%/i,
];

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return Number.NaN;
  }
  return Math.min(100, Math.max(0, value));
}

/**
 * Detect a utilization percentage from banner text.
 * - explicit "N%" near usage/limit copy wins, else
 * - a recognized "limit reached" phrase implies 100%.
 * Returns `undefined` when no known signal is present (=> graceful degrade).
 */
function detectUtilization(text: string): number | undefined {
  for (const pattern of EXPLICIT_PERCENT) {
    const match = pattern.exec(text);
    if (match) {
      const pct = clampPercent(Number(match[1]));
      if (Number.isFinite(pct)) {
        return pct;
      }
    }
  }

  for (const pattern of LIMIT_INDICATORS) {
    if (pattern.test(text)) {
      return 100;
    }
  }

  return undefined;
}

/**
 * Best-effort reset-time parsing. Supports a clock time ("resets 3:00 PM") and a
 * relative hint ("try again in 45 minutes"). Returns an ISO timestamp or
 * `undefined` when no time text is recognized (metric is still emitted).
 */
function parseResetAt(text: string, nowMs: number): string | undefined {
  const clock =
    /(?:reset|resets|resets\s+at|again|until|after|back)\b[^0-9]{0,16}(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?)/i.exec(
      text,
    );
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2]);
    const meridiem = clock[3].toLowerCase();
    if (Number.isFinite(hour) && Number.isFinite(minute) && hour <= 23 && minute <= 59) {
      if (hour === 12) {
        hour = 0;
      }
      if (meridiem.startsWith('p')) {
        hour += 12;
      }
      const ref = new Date(nowMs);
      let candidate = Date.UTC(
        ref.getUTCFullYear(),
        ref.getUTCMonth(),
        ref.getUTCDate(),
        hour,
        minute,
        0,
        0,
      );
      if (candidate <= nowMs) {
        candidate += 24 * 60 * 60 * 1000;
      }
      return new Date(candidate).toISOString();
    }
  }

  const relative =
    /(?:reset|resets|again|try\s+again|back)\b[^0-9]{0,16}in\s+(?:about\s+)?(\d{1,4})\s*(minutes?|mins?|hours?|hrs?)/i.exec(
      text,
    );
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    if (Number.isFinite(amount)) {
      const ms = unit.startsWith('h') ? amount * 60 * 60 * 1000 : amount * 60 * 1000;
      return new Date(nowMs + ms).toISOString();
    }
  }

  return undefined;
}

function buildUtilizationMetric(args: {
  provider: string;
  accountId: string;
  value: number;
  resetAt: string | undefined;
  nowMs: number;
}): NormalizedMetric {
  const metric: Record<string, unknown> = {
    provider: args.provider,
    accountId: args.accountId,
    metricType: 'utilization_pct',
    tier: TIER,
    unit: 'percent',
    value: args.value,
    lastCheckedAt: new Date(args.nowMs).toISOString(),
    isStale: false,
    source: RUNTIME,
    confidence: CONFIDENCE,
  };
  if (args.resetAt !== undefined) {
    metric.resetAt = args.resetAt;
  }
  // Validate against the frozen contract so malformed output can never escape.
  return NormalizedMetric.parse(metric);
}

function markStale(metrics: readonly NormalizedMetric[]): NormalizedMetric[] {
  return metrics.map((metric) => ({ ...metric, isStale: true }));
}

function degrade(
  lastGood: readonly NormalizedMetric[] | undefined,
  reason: string,
): ChatGptScrapeResult {
  return {
    metrics: markStale(lastGood ?? []),
    isStale: true,
    matched: false,
    reason,
  };
}

/**
 * Extract a best-effort ChatGPT Plus utilization metric from page HTML.
 *
 * Defensive contract: this function NEVER throws. Unknown/changed DOM degrades to
 * `{ isStale: true }` (with stale last-good when seeded). It emits ONLY the
 * derived `utilization_pct` number plus provenance — never message text, cookies,
 * tokens, or DOM snapshots.
 */
export function extractChatGptUsage(input: ChatGptScrapeInput): ChatGptScrapeResult {
  const provider = input.provider ?? PROVIDER;
  const now = input.now ?? Date.now;

  try {
    const text = htmlToText(input.html);
    if (text.length === 0) {
      return degrade(input.lastGood, 'empty-dom');
    }

    const utilization = detectUtilization(text);
    if (utilization === undefined || !Number.isFinite(utilization)) {
      return degrade(input.lastGood, 'unknown-dom');
    }

    const nowMs = now();
    const resetAt = parseResetAt(text, nowMs);
    const metric = buildUtilizationMetric({
      provider,
      accountId: input.accountId,
      value: utilization,
      resetAt,
      nowMs,
    });

    return { metrics: [metric], isStale: false, matched: true };
  } catch {
    // Any unexpected parsing failure degrades to stale rather than throwing.
    return degrade(input.lastGood, 'extract-failed');
  }
}

/**
 * Collector metadata mirroring the adapter contract surface so downstream wiring
 * (Task 22 extension) can treat collectors uniformly. The extractor input is a
 * DOM/HTML source rather than an `AdapterContext`, so this is NOT a server
 * `ProviderAdapter`; it is an extension-runtime, disallowed-tier collector.
 */
export const chatgptScrapeCollector = {
  id: COLLECTOR_ID,
  provider: PROVIDER,
  tier: TIER,
  runtime: RUNTIME,
  killSwitchKey: KILL_SWITCH_KEY,
  extract: extractChatGptUsage,
} as const;
