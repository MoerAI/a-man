import { getTableColumns, getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import {
  accounts,
  consentLedger,
  devices,
  encryptedCredentials,
  ingestionNonces,
  tenants,
  usageSnapshots,
} from './schema';

const columnNames = (table: Parameters<typeof getTableColumns>[0]) =>
  Object.keys(getTableColumns(table));

describe('Drizzle schema scaffold', () => {
  it('declares all required Task 4 tables', () => {
    expect([
      tenants,
      accounts,
      encryptedCredentials,
      usageSnapshots,
      devices,
      consentLedger,
      ingestionNonces,
    ].map(getTableName)).toEqual([
      'tenants',
      'accounts',
      'encrypted_credentials',
      'usage_snapshots',
      'devices',
      'consent_ledger',
      'ingestion_nonces',
    ]);
  });

  it('keeps account-centric provider metadata and normalized usage snapshot fields', () => {
    expect(columnNames(accounts)).toEqual(
      expect.arrayContaining(['accountId', 'tenantId', 'provider', 'label', 'tier']),
    );
    expect(columnNames(usageSnapshots)).toEqual(
      expect.arrayContaining([
        'snapshotId',
        'tenantId',
        'accountId',
        'provider',
        'metricType',
        'unit',
        'value',
        'source',
        'confidence',
        'provenance',
      ]),
    );
  });

  it('stores only envelope ciphertext and key ids for account credentials', () => {
    const columns = columnNames(encryptedCredentials);

    expect(columns).toEqual(expect.arrayContaining(['credentialId', 'accountId', 'ciphertext', 'keyId']));
    expect(columns.join(',')).not.toMatch(/apiKey|api_key|token|secret|password/i);
  });

  it('uses deviceId as the device primary key and stores an encrypted HMAC secret reference', () => {
    const columns = getTableColumns(devices);

    expect(Object.keys(columns)).toEqual(
      expect.arrayContaining(['deviceId', 'tenantId', 'encryptedHmacSecretRef', 'label', 'createdAt']),
    );
    expect(columns.deviceId.primary).toBe(true);
  });

  it('supports consent audit records and replay-protection nonces', () => {
    expect(columnNames(consentLedger)).toEqual(
      expect.arrayContaining(['consentId', 'tenantId', 'accountId', 'deviceId', 'action', 'createdAt']),
    );
    expect(columnNames(ingestionNonces)).toEqual(
      expect.arrayContaining(['deliveryId', 'deviceId', 'tenantId', 'receivedAt', 'expiresAt']),
    );
  });
});
