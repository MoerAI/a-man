/* global crypto, TextEncoder */
/**
 * Browser-runtime HMAC signer for the ingestion push contract.
 *
 * The shared `hmac` package signs with `node:crypto`, which is NOT available in
 * an MV3 service worker. This module re-implements the SAME canonical contract
 * using the Web Crypto API (`crypto.subtle`):
 *   - canonical signing bytes = `${timestamp}.` + rawBody (UTF-8)
 *   - HMAC-SHA256, hex-encoded
 *   - X-Ingest-Signature = `t=${timestamp},v1=${hex}`
 *
 * Header names and the freshness window come from `hmac/contract` (a zod-only,
 * browser-safe subpath) so the wire contract stays in lockstep with the server.
 * Parity with the node signer is asserted by `sign.test.ts`.
 */
import {
  DELIVERY_ID_HEADER,
  DEVICE_ID_HEADER,
  SIGNATURE_HEADER,
} from 'hmac/contract';

/**
 * Minimal Web Crypto surface used by the signer (injectable for tests).
 * Declared structurally (rather than via DOM lib types) so the module lints
 * cleanly under the repo's non-type-aware `no-undef` rule.
 */
export interface SubtleCryptoLike {
  importKey(
    format: 'raw',
    keyData: Uint8Array,
    algorithm: { name: 'HMAC'; hash: 'SHA-256' },
    extractable: boolean,
    keyUsages: readonly string[],
  ): Promise<unknown>;
  sign(algorithm: 'HMAC', key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

export interface CryptoLike {
  readonly subtle: SubtleCryptoLike;
  randomUUID(): string;
}

export interface SignOptions {
  readonly deviceId: string;
  /** Optional fixed delivery-id (UUID nonce). Defaults to `crypto.randomUUID()`. */
  readonly deliveryId?: string;
  /** Optional fixed unix-seconds timestamp. Defaults to `floor(now()/1000)`. */
  readonly timestamp?: number;
  /** Injectable Web Crypto implementation. Defaults to global `crypto`. */
  readonly cryptoImpl?: CryptoLike;
  /** Injectable clock (ms). Defaults to `Date.now`. */
  readonly now?: () => number;
}

function bytesToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function resolveCrypto(cryptoImpl?: CryptoLike): CryptoLike {
  if (cryptoImpl) {
    return cryptoImpl;
  }
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    return crypto as unknown as CryptoLike;
  }
  throw new Error('Web Crypto API is unavailable in this runtime');
}

/**
 * Compute the lowercase-hex HMAC-SHA256 signature (`v1`) over the canonical
 * `${timestamp}.${rawBody}` byte string. Pure async, no header formatting.
 */
export async function computeSignature(
  rawBody: string,
  secret: string,
  timestamp: number,
  cryptoImpl?: CryptoLike,
): Promise<string> {
  const webcrypto = resolveCrypto(cryptoImpl);
  const encoder = new TextEncoder();
  const key = await webcrypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await webcrypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${timestamp}.${rawBody}`),
  );
  return bytesToHex(signature);
}

/**
 * Build the signed `X-Ingest-*` header set for a raw request body. The returned
 * object is a plain `Record<string, string>` ready to spread into a fetch
 * `headers` map.
 */
export async function sign(
  rawBody: string,
  secret: string,
  options: SignOptions,
): Promise<Record<string, string>> {
  const webcrypto = resolveCrypto(options.cryptoImpl);
  const now = options.now ?? (() => Date.now());
  const timestamp = options.timestamp ?? Math.floor(now() / 1000);
  const v1 = await computeSignature(rawBody, secret, timestamp, webcrypto);

  return {
    [DEVICE_ID_HEADER]: options.deviceId,
    [SIGNATURE_HEADER]: `t=${timestamp},v1=${v1}`,
    [DELIVERY_ID_HEADER]: options.deliveryId ?? webcrypto.randomUUID(),
  };
}
