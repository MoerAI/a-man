/**
 * Cookie-swap multi-account switching.
 *
 * To collect usage for a SECOND same-provider account while a FIRST account is
 * the one currently logged in, the extension temporarily replaces the provider's
 * cookies with the target account's stored cookies, runs the collection, then
 * restores the original cookie state. Restoration runs in a `finally` block so
 * the live session is ALWAYS put back, even if collection throws.
 *
 * Raw cookie bytes flow only through the injected `CookieStore` (backed by
 * `chrome.cookies` in the extension) and the in-session collector fetch. They
 * are NEVER serialized into pushed metrics — that boundary is enforced by the
 * push path's secret-guard gate.
 */

/** A single cookie record (subset of `chrome.cookies.Cookie`). */
export interface CookieRecord {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: 'no_restriction' | 'lax' | 'strict' | 'unspecified';
  readonly expirationDate?: number;
  readonly hostOnly?: boolean;
  readonly session?: boolean;
  readonly storeId?: string;
}

/** Injectable cookie backend (adapts `chrome.cookies` in the SW). */
export interface CookieStore {
  getAll(filter: { domain: string }): Promise<CookieRecord[]>;
  set(cookie: CookieRecord): Promise<void>;
  remove(target: { name: string; domain: string; path: string }): Promise<void>;
}

async function replaceCookies(
  store: CookieStore,
  domain: string,
  from: readonly CookieRecord[],
  to: readonly CookieRecord[],
): Promise<void> {
  for (const cookie of from) {
    await store.remove({
      name: cookie.name,
      domain: cookie.domain || domain,
      path: cookie.path || '/',
    });
  }
  for (const cookie of to) {
    await store.set(cookie);
  }
}

/**
 * Run `collect` with `targetCookies` installed for `domain`, then restore the
 * cookie state that existed before the swap.
 *
 * The snapshot is taken BEFORE the swap and re-applied in `finally`, so the
 * original logged-in session is always restored — including when `collect`
 * rejects.
 */
export async function withSwappedCookies<T>(
  store: CookieStore,
  domain: string,
  targetCookies: readonly CookieRecord[],
  collect: () => Promise<T>,
): Promise<T> {
  const original = await store.getAll({ domain });
  try {
    await replaceCookies(store, domain, original, targetCookies);
    return await collect();
  } finally {
    const current = await store.getAll({ domain });
    await replaceCookies(store, domain, current, original);
  }
}
