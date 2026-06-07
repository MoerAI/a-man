import {
  boolean,
  index,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const tenants = pgTable('tenants', {
  tenantId: text('tenant_id').primaryKey(),
  label: text('label').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const accounts = pgTable(
  'accounts',
  {
    accountId: text('account_id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.tenantId),
    provider: text('provider').notNull(),
    label: text('label').notNull(),
    tier: text('tier').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantProviderIdx: index('accounts_tenant_provider_idx').on(table.tenantId, table.provider),
  }),
);

export const encryptedCredentials = pgTable(
  'encrypted_credentials',
  {
    credentialId: uuid('credential_id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.accountId),
    ciphertext: text('ciphertext').notNull(),
    keyId: text('key_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountIdx: index('encrypted_credentials_account_idx').on(table.accountId),
  }),
);

export const usageSnapshots = pgTable(
  'usage_snapshots',
  {
    snapshotId: uuid('snapshot_id').primaryKey().defaultRandom(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.tenantId),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.accountId),
    provider: text('provider').notNull(),
    metricType: text('metric_type').notNull(),
    tier: text('tier').notNull(),
    unit: text('unit').notNull(),
    value: numeric('value').notNull(),
    resetAt: timestamp('reset_at', { withTimezone: true }),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }).notNull(),
    isStale: boolean('is_stale').notNull(),
    source: text('source').notNull(),
    confidence: text('confidence').notNull(),
    provenance: jsonb('provenance').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountMetricIdx: index('usage_snapshots_account_metric_idx').on(
      table.accountId,
      table.metricType,
      table.createdAt,
    ),
    latestUniqueIdx: uniqueIndex('usage_snapshots_latest_unique_idx').on(
      table.tenantId,
      table.accountId,
      table.provider,
      table.metricType,
      table.tier,
      table.unit,
      table.source,
    ),
  }),
);

export const devices = pgTable(
  'devices',
  {
    deviceId: text('device_id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.tenantId),
    encryptedHmacSecretRef: text('encrypted_hmac_secret_ref').notNull(),
    label: text('label').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('devices_tenant_idx').on(table.tenantId),
  }),
);

export const consentLedger = pgTable(
  'consent_ledger',
  {
    consentId: uuid('consent_id').primaryKey().defaultRandom(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.tenantId),
    accountId: text('account_id').references(() => accounts.accountId),
    deviceId: text('device_id').references(() => devices.deviceId),
    action: text('action').notNull(),
    actorId: text('actor_id').notNull(),
    provenance: jsonb('provenance').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCreatedIdx: index('consent_ledger_tenant_created_idx').on(table.tenantId, table.createdAt),
  }),
);

export const ingestionNonces = pgTable(
  'ingestion_nonces',
  {
    deliveryId: uuid('delivery_id').primaryKey(),
    deviceId: text('device_id')
      .notNull()
      .references(() => devices.deviceId),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.tenantId),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    deviceDeliveryIdx: uniqueIndex('ingestion_nonces_device_delivery_idx').on(
      table.deviceId,
      table.deliveryId,
    ),
    expiresAtIdx: index('ingestion_nonces_expires_at_idx').on(table.expiresAt),
  }),
);
