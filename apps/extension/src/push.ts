/**
 * Signed push to the ingestion API.
 *
 * Egress pipeline (in order):
 *   1. Validate the batch against the frozen `PushBatch` contract.
 *   2. Run the `secret-guard` pre-send gate so secret-shaped bytes (raw cookies,
 *      session tokens, API keys) can NEVER leave the device.
 *   3. Sign the exact raw JSON body with the browser Web Crypto signer.
 *   4. POST the signed body to the ingestion endpoint.
 *
 * The signed `X-Ingest-*` headers exactly mirror the server-side `hmac` contract,
 * so the ingestion API verifies them with the per-device secret it already holds.
 */
import { preSendGuard } from 'secret-guard';
import { PushBatch } from 'shared-schema';

import { type CryptoLike, sign } from './sign';

export interface PushFetchResponse {
  readonly ok: boolean;
  readonly status: number;
}

export type PushFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<PushFetchResponse>;

export interface PushDependencies {
  readonly ingestUrl: string;
  /** Per-device HMAC secret (looked up server-side via X-Ingest-Device-Id). */
  readonly hmacSecret: string;
  readonly deviceId: string;
  readonly fetchImpl: PushFetch;
  /** Injectable Web Crypto implementation. Defaults to global `crypto`. */
  readonly cryptoImpl?: CryptoLike;
  /** Injectable clock (ms). Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Optional fixed delivery-id (UUID nonce). Defaults to `crypto.randomUUID()`. */
  readonly deliveryId?: string;
}

export interface PushResult {
  readonly ok: boolean;
  readonly status?: number;
  /** True when the batch was refused locally (never sent). */
  readonly blocked: boolean;
  readonly reason?: string;
}

/**
 * Validate, secret-guard, sign, and POST a normalized metric batch. Returns a
 * structured result; a blocked batch is never transmitted.
 */
export async function pushBatch(
  batch: PushBatch,
  deps: PushDependencies,
): Promise<PushResult> {
  const parsed = PushBatch.safeParse(batch);
  if (!parsed.success) {
    return { ok: false, blocked: true, reason: 'invalid_payload' };
  }

  const guard = preSendGuard(parsed.data);
  if (guard.block) {
    return { ok: false, blocked: true, reason: guard.reason ?? 'secret_shape_detected' };
  }

  const rawBody = JSON.stringify(parsed.data);
  const headers = await sign(rawBody, deps.hmacSecret, {
    deviceId: deps.deviceId,
    cryptoImpl: deps.cryptoImpl,
    now: deps.now,
    deliveryId: deps.deliveryId,
  });

  const response = await deps.fetchImpl(deps.ingestUrl, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: rawBody,
  });

  return { ok: response.ok, status: response.status, blocked: false };
}
