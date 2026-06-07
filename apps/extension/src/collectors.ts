/**
 * Web-usage collector wiring for the MV3 host.
 *
 * The extension speaks to three extension-runtime collectors:
 *   - T29 `collector-claude-web`   : structured claude.ai session usage
 *   - T30 `collector-chatgpt-web`  : structured chatgpt.com backend-api usage
 *   - T17 `collector-chatgpt`      : best-effort DOM-text fallback (disallowed)
 *
 * This module normalizes their differing shapes into a single `CollectorResult`
 * and enforces the "structured first, DOM fallback strictly secondary" policy:
 * the fragile T17 DOM scrape is only consulted when the structured T30 endpoint
 * is stale AND advertises `domFallbackAvailable` AND page HTML is sampleable.
 *
 * No official key-only API endpoints are polled here for subscription quota —
 * only the authenticated session collectors are used.
 */
import type { NormalizedMetric } from 'shared-schema';
import type { AdapterContext } from 'adapter-core';
import {
  createClaudeWebCollector,
  type ClaudeWebCollectorConfig,
} from 'collector-claude-web';
import {
  createChatGptWebCollector,
  type ChatGptWebCollectorConfig,
  type ChatGptWebCollectorContext,
} from 'collector-chatgpt-web';
import { extractChatGptUsage } from 'collector-chatgpt';

/** Unified collection outcome regardless of the underlying collector shape. */
export interface CollectorResult {
  readonly metrics: NormalizedMetric[];
  /** Session needs re-authentication (login expired / missing). */
  readonly reauth: boolean;
  /** Returned metrics are stale last-good rather than a fresh reading. */
  readonly isStale: boolean;
  /** True when the T17 DOM fallback supplied the returned metrics. */
  readonly domFallbackUsed: boolean;
}

function anyStale(metrics: readonly NormalizedMetric[]): boolean {
  return metrics.length > 0 && metrics.some((metric) => metric.isStale);
}

/**
 * Collect Claude web usage (T29). The collector reads a structured JSON usage
 * endpoint authenticated by the in-session cookie supplied through
 * `ctx.credentials`. Drift/expiry degrade to stale last-good with `reauth`.
 */
export async function collectClaudeWeb(
  config: ClaudeWebCollectorConfig,
  ctx: AdapterContext,
): Promise<CollectorResult> {
  const collector = createClaudeWebCollector(config);
  const { metrics, reauth } = await collector.fetchUsageWithHints(ctx);
  return {
    metrics: [...metrics],
    reauth,
    isStale: reauth || anyStale(metrics),
    domFallbackUsed: false,
  };
}

/** Options for ChatGPT collection with an optional DOM-fallback HTML sampler. */
export interface ChatGptCollectionOptions {
  readonly config: ChatGptWebCollectorConfig;
  readonly ctx: ChatGptWebCollectorContext;
  /**
   * Best-effort page-HTML sampler used ONLY for the secondary T17 DOM fallback.
   * In the extension this returns `document.documentElement.outerHTML` from an
   * authenticated chatgpt.com tab. Omit to disable DOM fallback entirely.
   */
  readonly getPageHtml?: () => Promise<string | undefined> | string | undefined;
}

/**
 * Collect ChatGPT web usage (T30) with a strictly-secondary T17 DOM fallback.
 *
 * Order of preference:
 *   1. Fresh structured backend-api metrics (T30) — returned as-is.
 *   2. If T30 is stale AND `domFallbackAvailable` AND HTML can be sampled, try
 *      the T17 DOM scrape. Only a *matched* scrape replaces the stale result.
 *   3. Otherwise return the stale T30 last-good.
 */
export async function collectChatGptWeb(
  options: ChatGptCollectionOptions,
): Promise<CollectorResult> {
  const collector = createChatGptWebCollector(options.config);
  const result = await collector.fetchUsage(options.ctx);

  if (!result.isStale) {
    return {
      metrics: [...result.metrics],
      reauth: result.hints.reauth,
      isStale: false,
      domFallbackUsed: false,
    };
  }

  if (result.hints.domFallbackAvailable && options.getPageHtml) {
    const html = await options.getPageHtml();
    if (typeof html === 'string' && html.length > 0) {
      const scrape = extractChatGptUsage({
        html,
        accountId: options.config.accountId,
        provider: options.config.provider,
        lastGood: result.metrics,
      });
      if (scrape.matched) {
        return {
          metrics: [...scrape.metrics],
          reauth: result.hints.reauth,
          isStale: scrape.isStale,
          domFallbackUsed: true,
        };
      }
    }
  }

  return {
    metrics: [...result.metrics],
    reauth: result.hints.reauth,
    isStale: true,
    domFallbackUsed: false,
  };
}
