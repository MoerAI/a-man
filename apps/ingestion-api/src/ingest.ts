import {
  DEVICE_ID_HEADER,
  FRESHNESS_WINDOW_SECONDS,
  SIGNATURE_HEADER,
  isTimestampFresh,
  type RecordDelivery,
  type VerifyHeaders,
  verify,
} from 'hmac';
import { assertNoSecrets, SecretLeakError } from 'secret-guard';
import { PushBatch, type NormalizedMetric } from 'shared-schema';
import { type Device, type TenantScopedStore, withTenant } from 'db';

import { createDbReplayRecorder } from './replay';

export type IngestRequest = {
  rawBody: string;
  headers: VerifyHeaders;
};

export type IngestResponse = {
  status: 200 | 400 | 401 | 409 | 422;
  body: { ok: true; written: number } | { error: string };
};

export type ResolveHmacSecret = (encryptedHmacSecretRef: string, device: Device) => string | Buffer | null | Promise<string | Buffer | null>;

export type IngestDependencies = {
  store: TenantScopedStore;
  resolveHmacSecret: ResolveHmacSecret;
  now?: () => number;
  recordDelivery?: RecordDelivery;
};

const signatureTimestampPattern = /^t=(\d+),v1=[a-f0-9]+$/i;

export async function handleIngest(request: IngestRequest, dependencies: IngestDependencies): Promise<IngestResponse> {
  const deviceId = getHeader(request.headers, DEVICE_ID_HEADER);
  if (!deviceId) {
    return unauthorized();
  }

  const device = findDeviceById(dependencies.store, deviceId);
  if (!device) {
    return unauthorized();
  }

  const timestamp = getSignatureTimestamp(request.headers);
  const nowSeconds = Math.floor((dependencies.now?.() ?? Date.now()) / 1000);
  if (timestamp === null || !isTimestampFresh(timestamp, nowSeconds, FRESHNESS_WINDOW_SECONDS)) {
    return unauthorized();
  }

  let replayDetected = false;
  const recordDelivery = dependencies.recordDelivery ?? createDbReplayRecorder(dependencies.store, () => device.tenantId);
  const verified = await verify(
    request.rawBody,
    request.headers,
    async (headerDeviceId) => {
      if (headerDeviceId !== device.deviceId) {
        return null;
      }

      return dependencies.resolveHmacSecret(device.encryptedHmacSecretRef, device);
    },
    {
      toleranceSec: FRESHNESS_WINDOW_SECONDS,
      replayTtlSec: FRESHNESS_WINDOW_SECONDS,
      now: () => nowSeconds,
      recordDelivery: async (delivery) => {
        const inserted = await recordDelivery(delivery);
        replayDetected = !inserted;
        return inserted;
      },
    },
  );

  if (!verified) {
    return replayDetected ? conflict() : unauthorized();
  }

  const parsedJson = parseJson(request.rawBody);
  if (!parsedJson.ok) {
    return badRequest('invalid_json');
  }

  try {
    assertNoSecrets(parsedJson.value);
  } catch (error) {
    if (error instanceof SecretLeakError) {
      return unprocessable();
    }

    throw error;
  }

  const parsedBatch = PushBatch.safeParse(parsedJson.value);
  if (!parsedBatch.success) {
    return badRequest('invalid_payload');
  }

  const tenant = withTenant(dependencies.store, device.tenantId, () => new Date(dependencies.now?.() ?? Date.now()));
  let written = 0;
  for (const batchMetric of parsedBatch.data.metrics) {
    const snapshot = await tenant.snapshots.upsertLatest(toSnapshotInput(batchMetric));
    if (!snapshot) {
      return badRequest('invalid_payload');
    }
    written += 1;
  }

  return { status: 200, body: { ok: true, written } };
}

function findDeviceById(store: TenantScopedStore, deviceId: string): Device | null {
  return store.devices.find((device) => device.deviceId === deviceId) ?? null;
}

function getSignatureTimestamp(headers: VerifyHeaders): number | null {
  const signature = getHeader(headers, SIGNATURE_HEADER);
  const match = signature ? signatureTimestampPattern.exec(signature) : null;
  if (!match) {
    return null;
  }

  const timestamp = Number(match[1]);
  return Number.isSafeInteger(timestamp) ? timestamp : null;
}

function getHeader(headers: VerifyHeaders, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get: (headerName: string) => string | null | undefined }).get(name) ?? undefined;
  }

  return (headers as Record<string, string | undefined>)[name];
}

function parseJson(rawBody: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(rawBody) as unknown };
  } catch {
    return { ok: false };
  }
}

function toSnapshotInput(metric: NormalizedMetric) {
  return {
    accountId: metric.accountId,
    provider: metric.provider,
    metricType: metric.metricType,
    tier: metric.tier,
    unit: metric.unit,
    value: metric.value.toString(),
    resetAt: metric.resetAt ? new Date(metric.resetAt) : null,
    lastCheckedAt: new Date(metric.lastCheckedAt),
    isStale: metric.isStale,
    source: metric.source,
    confidence: metric.confidence,
    provenance: {
      provider: metric.provider,
      accountId: metric.accountId,
    },
  };
}

function unauthorized(): IngestResponse {
  return { status: 401, body: { error: 'unauthorized' } };
}

function conflict(): IngestResponse {
  return { status: 409, body: { error: 'replay_detected' } };
}

function badRequest(error: string): IngestResponse {
  return { status: 400, body: { error } };
}

function unprocessable(): IngestResponse {
  return { status: 422, body: { error: 'secret_shape_detected' } };
}
