/* global fetch */
/**
 * MV3 service-worker entry: wires the tested core (collectors, cookie-swap,
 * sign, push, resumable sweep) to real `chrome.*` APIs.
 *
 * Browser-runtime only — no `node:*` imports. The actual resume/restore logic
 * lives in the unit-tested core modules; this file is the thin integration glue
 * that adapts chrome's cookie/storage/alarm APIs to the injectable seams and
 * registers the background lifecycle listeners.
 */
import type {
  AdapterContext,
  AdapterCredentialsAccessor,
  AdapterPollGovernor,
} from 'adapter-core';

import { type CookieRecord, type CookieStore } from './cookie-swap';
import { type CollectorResult, collectChatGptWeb, collectClaudeWeb } from './collectors';
import { type PushFetch, type PushResult, pushBatch } from './push';
import { type CryptoLike } from './sign';
import {
  type SweepAccount,
  type SweepAccountResult,
  type SweepDependencies,
  sweepAccount,
} from './sweep';
import { type StorageArea, runResumableSweep } from './service-worker-core';

// --- Minimal chrome typings (avoids a hard dependency on @types/chrome) -------

interface ChromeCookie extends CookieRecord {
  readonly hostOnly?: boolean;
  readonly session?: boolean;
}

interface ChromeCookiesApi {
  getAll(details: { domain?: string }): Promise<ChromeCookie[]>;
  set(details: {
    url: string;
    name: string;
    value: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    sameSite?: CookieRecord['sameSite'];
    expirationDate?: number;
  }): Promise<ChromeCookie | null>;
  remove(details: { url: string; name: string }): Promise<unknown>;
}

interface ChromeStorageLocal {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

interface ChromeEvent<TListener> {
  addListener(listener: TListener): void;
}

interface ChromeAlarmsApi {
  create(name: string, info: { periodInMinutes?: number; delayInMinutes?: number }): void;
  onAlarm: ChromeEvent<(alarm: { name: string }) => void>;
}

interface ChromeRuntimeApi {
  onStartup: ChromeEvent<() => void>;
  onInstalled: ChromeEvent<() => void>;
}

export interface ChromeLike {
  readonly cookies: ChromeCookiesApi;
  readonly storage: { readonly local: ChromeStorageLocal };
  readonly alarms: ChromeAlarmsApi;
  readonly runtime: ChromeRuntimeApi;
}

// --- Configuration seams ------------------------------------------------------

export interface ServiceWorkerConfig {
  readonly ingestUrl: string;
  readonly alarmName?: string;
  readonly periodInMinutes?: number;
  /** Loads the ordered set of accounts to sweep (e.g. from synced config). */
  loadAccounts(): Promise<SweepAccount[]>;
  /** Resolves the per-device HMAC secret used to sign the push. */
  resolveHmacSecret(deviceId: string): Promise<string | undefined>;
  /** Optional kill-switch keys that should suppress a collector. */
  loadDisabledCollectors?(): Promise<readonly string[]>;
  /** Optional page-HTML sampler powering the secondary T17 DOM fallback. */
  getPageHtml?(account: SweepAccount): Promise<string | undefined>;
}

export interface ServiceWorkerOptions {
  readonly chrome: ChromeLike;
  readonly config: ServiceWorkerConfig;
  readonly fetchImpl?: PushFetch;
  readonly cryptoImpl?: CryptoLike;
  readonly now?: () => number;
}

const DEFAULT_ALARM_NAME = 'extension:usage-sweep';
const DEFAULT_PERIOD_MINUTES = 30;

// --- chrome adapters ----------------------------------------------------------

function cookieUrl(domain: string, path: string): string {
  return `https://${domain.replace(/^\./, '')}${path || '/'}`;
}

export function buildCookieStore(cookies: ChromeCookiesApi): CookieStore {
  return {
    async getAll(filter) {
      const records = await cookies.getAll({ domain: filter.domain });
      return records.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expirationDate: cookie.expirationDate,
      }));
    },
    async set(cookie) {
      await cookies.set({
        url: cookieUrl(cookie.domain, cookie.path),
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expirationDate: cookie.expirationDate,
      });
    },
    async remove(target) {
      await cookies.remove({ url: cookieUrl(target.domain, target.path), name: target.name });
    },
  };
}

export function buildStorageArea(local: ChromeStorageLocal): StorageArea {
  return {
    async get(key) {
      const record = await local.get(key);
      return record[key];
    },
    async set(key, value) {
      await local.set({ [key]: value });
    },
    async remove(key) {
      await local.remove(key);
    },
  };
}

const defaultFetch: PushFetch = async (url, init) => {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
  });
  return { ok: response.ok, status: response.status };
};

// --- Collector context wiring -------------------------------------------------

const consoleLogger = {
  info: (message: string, meta?: Record<string, unknown>) => console.warn(`[ext] ${message}`, meta ?? {}),
  warn: (message: string, meta?: Record<string, unknown>) => console.warn(`[ext] ${message}`, meta ?? {}),
  error: (message: string, meta?: Record<string, unknown>) => console.error(`[ext] ${message}`, meta ?? {}),
};

/**
 * Build a credentials accessor that returns the CURRENT cookie header for a
 * provider domain. Because cookie-swap installs the active account's cookies
 * before collection, this reflects the account being swept. The raw cookie is
 * used only in the in-session collector's outbound `Cookie` header and never
 * reaches the push path.
 */
function cookieCredentials(cookieStore: CookieStore, domain: string): AdapterCredentialsAccessor {
  return {
    async get() {
      const cookies = await cookieStore.getAll({ domain });
      if (cookies.length === 0) {
        return undefined;
      }
      return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
    },
  };
}

async function collectForAccount(
  account: SweepAccount,
  options: ServiceWorkerOptions,
  cookieStore: CookieStore,
  disabled: ReadonlySet<string>,
): Promise<CollectorResult> {
  const pollGovernor: AdapterPollGovernor = {
    isKillSwitchEnabled: (key) => disabled.has(key),
  };

  if (account.provider === 'chatgpt') {
    return collectChatGptWeb({
      config: { accountId: account.accountId },
      ctx: { logger: consoleLogger, emitDrift: () => undefined },
      getPageHtml: options.config.getPageHtml
        ? () => options.config.getPageHtml?.(account)
        : undefined,
    });
  }

  const ctx: AdapterContext = {
    credentials: cookieCredentials(cookieStore, account.cookieDomain),
    pollGovernor,
    logger: consoleLogger,
    emitDrift: () => undefined,
  };
  return collectClaudeWeb({ accountId: account.accountId }, ctx);
}

// --- Runtime ------------------------------------------------------------------

export interface ServiceWorkerRuntime {
  /** Run (or resume) a full sweep immediately. */
  runSweepNow(): Promise<SweepAccountResult[]>;
  /** Register alarm + lifecycle listeners that resume the sweep. */
  register(): void;
}

export function createServiceWorkerRuntime(options: ServiceWorkerOptions): ServiceWorkerRuntime {
  const { chrome, config } = options;
  const cookieStore = buildCookieStore(chrome.cookies);
  const storage = buildStorageArea(chrome.storage.local);
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const alarmName = config.alarmName ?? DEFAULT_ALARM_NAME;

  const push = async (
    batch: Parameters<SweepDependencies['push']>[0],
    account: SweepAccount,
  ): Promise<PushResult> => {
    const secret = await config.resolveHmacSecret(account.deviceId);
    if (!secret) {
      return { ok: false, blocked: true, reason: 'no_device_secret' };
    }
    return pushBatch(batch, {
      ingestUrl: config.ingestUrl,
      hmacSecret: secret,
      deviceId: account.deviceId,
      fetchImpl,
      cryptoImpl: options.cryptoImpl,
      now: options.now,
    });
  };

  async function runSweepNow(): Promise<SweepAccountResult[]> {
    const accounts = await config.loadAccounts();
    const disabled = new Set(await (config.loadDisabledCollectors?.() ?? Promise.resolve([])));

    const sweepDeps: SweepDependencies = {
      cookieStore,
      collect: (account) => collectForAccount(account, options, cookieStore, disabled),
      push,
      logger: consoleLogger,
    };

    return runResumableSweep({
      storage,
      accounts,
      sweepAccount: (account) => sweepAccount(account, sweepDeps),
      now: options.now,
      logger: consoleLogger,
    });
  }

  function register(): void {
    chrome.alarms.create(alarmName, {
      periodInMinutes: config.periodInMinutes ?? DEFAULT_PERIOD_MINUTES,
      delayInMinutes: 1,
    });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === alarmName) {
        void runSweepNow();
      }
    });
    // On worker revival, resume any sweep interrupted by termination.
    chrome.runtime.onStartup.addListener(() => {
      void runSweepNow();
    });
    chrome.runtime.onInstalled.addListener(() => {
      void runSweepNow();
    });
  }

  return { runSweepNow, register };
}

// Auto-register when running inside an actual extension service worker.
const maybeChrome = (globalThis as unknown as { chrome?: ChromeLike }).chrome;
const maybeConfig = (globalThis as unknown as { __EXTENSION_CONFIG__?: ServiceWorkerConfig })
  .__EXTENSION_CONFIG__;
if (maybeChrome && maybeConfig) {
  createServiceWorkerRuntime({ chrome: maybeChrome, config: maybeConfig }).register();
}
