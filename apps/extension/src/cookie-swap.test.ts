import { beforeEach, describe, expect, it } from 'vitest';

import { type CookieRecord, type CookieStore, withSwappedCookies } from './cookie-swap';

/** In-memory cookie jar keyed by `name` for a single domain. */
function createMemoryStore(domain: string, initial: CookieRecord[]): {
  store: CookieStore;
  snapshot(): CookieRecord[];
  ops: string[];
} {
  const jar = new Map<string, CookieRecord>();
  for (const cookie of initial) {
    jar.set(cookie.name, cookie);
  }
  const ops: string[] = [];

  const store: CookieStore = {
    async getAll(filter) {
      expect(filter.domain).toBe(domain);
      return [...jar.values()];
    },
    async set(cookie) {
      ops.push(`set:${cookie.name}=${cookie.value}`);
      jar.set(cookie.name, cookie);
    },
    async remove(target) {
      ops.push(`remove:${target.name}`);
      jar.delete(target.name);
    },
  };

  return { store, snapshot: () => [...jar.values()], ops };
}

const DOMAIN = 'claude.ai';

function cookie(name: string, value: string): CookieRecord {
  return { name, value, domain: DOMAIN, path: '/' };
}

describe('withSwappedCookies', () => {
  let original: CookieRecord[];
  let target: CookieRecord[];

  beforeEach(() => {
    original = [cookie('sessionKey', 'acct-A-session'), cookie('csrf', 'acct-A-csrf')];
    target = [cookie('sessionKey', 'acct-B-session')];
  });

  it('installs target cookies during collection then restores the original state', async () => {
    const { store, snapshot } = createMemoryStore(DOMAIN, original);
    let cookiesDuringCollect: CookieRecord[] = [];

    const result = await withSwappedCookies(store, DOMAIN, target, async () => {
      cookiesDuringCollect = await store.getAll({ domain: DOMAIN });
      return 'collected';
    });

    expect(result).toBe('collected');
    // During collection only the target account's cookies were present.
    expect(cookiesDuringCollect.map((c) => `${c.name}=${c.value}`)).toEqual([
      'sessionKey=acct-B-session',
    ]);
    // After the swap, the original logged-in session is fully restored.
    expect(snapshot().map((c) => `${c.name}=${c.value}`).sort()).toEqual([
      'csrf=acct-A-csrf',
      'sessionKey=acct-A-session',
    ]);
  });

  it('restores the original cookie state even when collection throws', async () => {
    const { store, snapshot } = createMemoryStore(DOMAIN, original);

    await expect(
      withSwappedCookies(store, DOMAIN, target, async () => {
        throw new Error('collector exploded mid-swap');
      }),
    ).rejects.toThrow('collector exploded mid-swap');

    expect(snapshot().map((c) => `${c.name}=${c.value}`).sort()).toEqual([
      'csrf=acct-A-csrf',
      'sessionKey=acct-A-session',
    ]);
  });

  it('clears prior cookies before installing the target set', async () => {
    const { store, ops } = createMemoryStore(DOMAIN, original);

    await withSwappedCookies(store, DOMAIN, target, async () => undefined);

    // Original cookies are removed before the target cookie is set.
    const firstSet = ops.findIndex((op) => op.startsWith('set:'));
    const removesBeforeFirstSet = ops.slice(0, firstSet).filter((op) => op.startsWith('remove:'));
    expect(removesBeforeFirstSet).toContain('remove:sessionKey');
    expect(removesBeforeFirstSet).toContain('remove:csrf');
  });
});
