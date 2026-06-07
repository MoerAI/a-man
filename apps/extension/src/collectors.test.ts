import { describe, expect, it, vi } from 'vitest';
import type { AdapterContext } from 'adapter-core';
import type { FetchLike, FetchResponseLike } from 'collector-claude-web';
import type {
  ChatGptWebCollectorContext,
  FetchLike as ChatGptFetchLike,
} from 'collector-chatgpt-web';

import { collectChatGptWeb, collectClaudeWeb } from './collectors';

function jsonResponse(body: unknown, init?: { status?: number; ok?: boolean; contentType?: string }): FetchResponseLike {
  const status = init?.status ?? 200;
  return {
    status,
    ok: init?.ok ?? (status >= 200 && status < 300),
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? (init?.contentType ?? 'application/json') : null,
    },
    json: async () => body,
  };
}

function silentLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function adapterContext(sessionCookie: string | undefined): AdapterContext {
  return {
    credentials: { get: async () => sessionCookie },
    pollGovernor: { isKillSwitchEnabled: () => false },
    logger: silentLogger(),
    emitDrift: vi.fn(),
  };
}

function chatGptContext(): ChatGptWebCollectorContext {
  return { logger: silentLogger(), emitDrift: vi.fn() };
}

describe('collectClaudeWeb (T29)', () => {
  it('returns fresh structured utilization metrics', async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({
        utilization: {
          five_hour: { utilization_pct: 42.5, reset_at: '2026-06-05T22:00:00Z' },
          seven_day: { utilization_pct: 10, reset_at: '2026-06-12T22:00:00Z' },
        },
      });

    const result = await collectClaudeWeb(
      { accountId: 'acct-claude-1', fetchImpl },
      adapterContext('sessionKey=live-cookie'),
    );

    expect(result.reauth).toBe(false);
    expect(result.isStale).toBe(false);
    expect(result.domFallbackUsed).toBe(false);
    expect(result.metrics).toHaveLength(2);
    expect(result.metrics[0]).toMatchObject({
      provider: 'claude',
      accountId: 'acct-claude-1',
      metricType: 'utilization_pct',
      source: 'extension',
      value: 42.5,
    });
  });

  it('flags reauth when the session cookie is missing', async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({});
    const result = await collectClaudeWeb(
      { accountId: 'acct-claude-1', fetchImpl },
      adapterContext(undefined),
    );

    expect(result.reauth).toBe(true);
    expect(result.isStale).toBe(true);
  });
});

describe('collectChatGptWeb (T30 + T17 fallback)', () => {
  const freshFetch: ChatGptFetchLike = async (url) => {
    if (url.includes('/codex/')) {
      return jsonResponse({ codex: { used: 30, limit: 100 } });
    }
    return jsonResponse({ plan: { used: 5, limit: 50 } });
  };

  it('returns fresh structured metrics without touching the DOM fallback', async () => {
    const getPageHtml = vi.fn(async () => '<html>should not be read</html>');

    const result = await collectChatGptWeb({
      config: { accountId: 'acct-gpt-1', fetchImpl: freshFetch },
      ctx: chatGptContext(),
      getPageHtml,
    });

    expect(result.isStale).toBe(false);
    expect(result.domFallbackUsed).toBe(false);
    expect(result.metrics).toHaveLength(2);
    expect(getPageHtml).not.toHaveBeenCalled();
  });

  it('falls back to the T17 DOM scrape only when the structured endpoint is stale', async () => {
    const downFetch: ChatGptFetchLike = async () => jsonResponse({}, { status: 503, ok: false });
    const getPageHtml = vi.fn(async () => "<div>You've reached your usage limit for GPT-4.</div>");

    const result = await collectChatGptWeb({
      config: { accountId: 'acct-gpt-1', fetchImpl: downFetch },
      ctx: chatGptContext(),
      getPageHtml,
    });

    expect(getPageHtml).toHaveBeenCalledTimes(1);
    expect(result.domFallbackUsed).toBe(true);
    expect(result.metrics).toHaveLength(1);
    expect(result.metrics[0]).toMatchObject({
      provider: 'chatgpt',
      accountId: 'acct-gpt-1',
      metricType: 'utilization_pct',
      tier: 'disallowed',
      value: 100,
    });
  });

  it('returns the stale structured result when no DOM sampler is provided', async () => {
    const downFetch: ChatGptFetchLike = async () => jsonResponse({}, { status: 503, ok: false });

    const result = await collectChatGptWeb({
      config: { accountId: 'acct-gpt-1', fetchImpl: downFetch },
      ctx: chatGptContext(),
    });

    expect(result.isStale).toBe(true);
    expect(result.domFallbackUsed).toBe(false);
    expect(result.metrics).toHaveLength(0);
  });
});
