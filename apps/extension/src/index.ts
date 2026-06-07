/**
 * Public surface for the MV3 extension host.
 *
 * Browser-runtime only: nothing here imports `node:*` modules. Signing uses Web
 * Crypto, collectors are the extension-runtime web collectors (T17/T29/T30), and
 * the push path is secret-guarded before egress.
 */
export {
  computeSignature,
  sign,
  type CryptoLike,
  type SignOptions,
} from './sign';

export {
  withSwappedCookies,
  type CookieRecord,
  type CookieStore,
} from './cookie-swap';

export {
  collectChatGptWeb,
  collectClaudeWeb,
  type ChatGptCollectionOptions,
  type CollectorResult,
} from './collectors';

export {
  pushBatch,
  type PushDependencies,
  type PushFetch,
  type PushFetchResponse,
  type PushResult,
} from './push';

export {
  runSweep,
  sweepAccount,
  type SweepAccount,
  type SweepAccountResult,
  type SweepDependencies,
  type SweepLogger,
} from './sweep';

export {
  runResumableSweep,
  SWEEP_STATE_KEY,
  type PersistedSweepState,
  type ResumableSweepDependencies,
  type ResumableSweepLogger,
  type StorageArea,
} from './service-worker-core';
