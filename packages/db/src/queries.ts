import type { InferInsertModel, InferSelectModel } from 'drizzle-orm';

import {
  accounts,
  consentLedger,
  devices,
  encryptedCredentials,
  ingestionNonces,
  tenants,
  usageSnapshots,
} from './schema';

export type Tenant = InferSelectModel<typeof tenants>;
export type NewTenant = InferInsertModel<typeof tenants>;
export type Account = InferSelectModel<typeof accounts>;
export type NewAccount = InferInsertModel<typeof accounts>;
export type EncryptedCredential = InferSelectModel<typeof encryptedCredentials>;
export type NewEncryptedCredential = InferInsertModel<typeof encryptedCredentials>;
export type UsageSnapshot = InferSelectModel<typeof usageSnapshots>;
export type NewUsageSnapshot = InferInsertModel<typeof usageSnapshots>;
export type Device = InferSelectModel<typeof devices>;
export type NewDevice = InferInsertModel<typeof devices>;
export type ConsentRecord = InferSelectModel<typeof consentLedger>;
export type NewConsentRecord = InferInsertModel<typeof consentLedger>;
export type IngestionNonce = InferSelectModel<typeof ingestionNonces>;
export type NewIngestionNonce = InferInsertModel<typeof ingestionNonces>;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type TenantScopedStore = ReturnType<typeof createMemoryTenantStore>;

type Clock = () => Date;

type AccountInput = Omit<NewAccount, 'tenantId' | 'createdAt' | 'updatedAt'>;
type AccountPatch = Partial<Pick<Account, 'provider' | 'label' | 'tier'>>;
type DeviceInput = Omit<NewDevice, 'tenantId' | 'createdAt' | 'updatedAt'>;
type DevicePatch = Partial<Pick<Device, 'encryptedHmacSecretRef' | 'label'>>;
type CredentialInput = Omit<NewEncryptedCredential, 'credentialId' | 'createdAt' | 'updatedAt'>;
type SnapshotInput = Omit<NewUsageSnapshot, 'snapshotId' | 'tenantId' | 'createdAt'>;
type ConsentInput = Omit<NewConsentRecord, 'consentId' | 'tenantId' | 'createdAt'>;
type NonceInput = Omit<NewIngestionNonce, 'tenantId'>;

const defaultClock: Clock = () => new Date();

const ids = {
  credential: 0,
  snapshot: 0,
  consent: 0,
};

const nextId = (kind: keyof typeof ids) => {
  ids[kind] += 1;
  return `00000000-0000-4000-8000-${ids[kind].toString().padStart(12, '0')}`;
};

const sameSnapshotSlot = (left: UsageSnapshot, right: SnapshotInput, tenantId: string) =>
  left.tenantId === tenantId &&
  left.accountId === right.accountId &&
  left.provider === right.provider &&
  left.metricType === right.metricType &&
  left.tier === right.tier &&
  left.unit === right.unit &&
  left.source === right.source;

export const createMemoryTenantStore = () => ({
  tenants: [] as Tenant[],
  accounts: [] as Account[],
  credentials: [] as EncryptedCredential[],
  snapshots: [] as UsageSnapshot[],
  devices: [] as Device[],
  consent: [] as ConsentRecord[],
  nonces: [] as IngestionNonce[],
});

export const withTenant = (store: TenantScopedStore, tenantId: string, clock: Clock = defaultClock) => {
  const now = () => clock();
  const ownsAccount = (accountId: string) =>
    store.accounts.some((account) => account.tenantId === tenantId && account.accountId === accountId);
  const ownsDevice = (deviceId: string) =>
    store.devices.some((device) => device.tenantId === tenantId && device.deviceId === deviceId);

  return {
    tenants: {
      async upsert(input: Omit<NewTenant, 'createdAt' | 'updatedAt'>) {
        const existing = store.tenants.find((tenant) => tenant.tenantId === tenantId);
        if (existing) {
          existing.label = input.label;
          existing.updatedAt = now();
          return existing;
        }

        const row: Tenant = { tenantId, label: input.label, createdAt: now(), updatedAt: now() };
        store.tenants.push(row);
        return row;
      },
    },
    accounts: {
      async list() {
        return store.accounts.filter((account) => account.tenantId === tenantId);
      },
      async get(accountId: string) {
        return store.accounts.find((account) => account.tenantId === tenantId && account.accountId === accountId) ?? null;
      },
      async upsert(input: AccountInput) {
        const existing = store.accounts.find(
          (account) => account.tenantId === tenantId && account.accountId === input.accountId,
        );
        if (existing) {
          existing.provider = input.provider;
          existing.label = input.label;
          existing.tier = input.tier;
          existing.updatedAt = now();
          return existing;
        }

        const row: Account = { ...input, tenantId, createdAt: now(), updatedAt: now() };
        store.accounts.push(row);
        return row;
      },
      async update(accountId: string, patch: AccountPatch) {
        const existing = store.accounts.find((account) => account.tenantId === tenantId && account.accountId === accountId);
        if (!existing) {
          return null;
        }

        Object.assign(existing, patch, { updatedAt: now() });
        return existing;
      },
      async delete(accountId: string) {
        const before = store.accounts.length;
        store.accounts = store.accounts.filter((account) => account.tenantId !== tenantId || account.accountId !== accountId);
        return store.accounts.length !== before;
      },
    },
    devices: {
      async list() {
        return store.devices.filter((device) => device.tenantId === tenantId);
      },
      async get(deviceId: string) {
        return store.devices.find((device) => device.tenantId === tenantId && device.deviceId === deviceId) ?? null;
      },
      async upsert(input: DeviceInput) {
        const existing = store.devices.find((device) => device.tenantId === tenantId && device.deviceId === input.deviceId);
        if (existing) {
          existing.encryptedHmacSecretRef = input.encryptedHmacSecretRef;
          existing.label = input.label;
          existing.updatedAt = now();
          return existing;
        }

        const row: Device = { ...input, tenantId, createdAt: now(), updatedAt: now() };
        store.devices.push(row);
        return row;
      },
      async update(deviceId: string, patch: DevicePatch) {
        const existing = store.devices.find((device) => device.tenantId === tenantId && device.deviceId === deviceId);
        if (!existing) {
          return null;
        }

        Object.assign(existing, patch, { updatedAt: now() });
        return existing;
      },
    },
    credentials: {
      async insertEncrypted(input: CredentialInput) {
        if (!ownsAccount(input.accountId)) {
          return null;
        }

        const row: EncryptedCredential = {
          ...input,
          credentialId: nextId('credential'),
          createdAt: now(),
          updatedAt: now(),
        };
        store.credentials.push(row);
        return row;
      },
      async listForAccount(accountId: string) {
        if (!ownsAccount(accountId)) {
          return [];
        }

        return store.credentials.filter((credential) => credential.accountId === accountId);
      },
    },
    snapshots: {
      async upsertLatest(input: SnapshotInput) {
        if (!ownsAccount(input.accountId)) {
          return null;
        }

        const existing = store.snapshots.find((snapshot) => sameSnapshotSlot(snapshot, input, tenantId));
        if (existing) {
          if (existing.lastCheckedAt >= input.lastCheckedAt) {
            return existing;
          }

          Object.assign(existing, input);
          return existing;
        }

        const row: UsageSnapshot = {
          ...input,
          tenantId,
          snapshotId: nextId('snapshot'),
          resetAt: input.resetAt ?? null,
          createdAt: now(),
        };
        store.snapshots.push(row);
        return row;
      },
      async listLatestForAccount(accountId: string) {
        if (!ownsAccount(accountId)) {
          return [];
        }

        return store.snapshots.filter((snapshot) => snapshot.tenantId === tenantId && snapshot.accountId === accountId);
      },
    },
    consent: {
      async insert(input: ConsentInput) {
        if ((input.accountId && !ownsAccount(input.accountId)) || (input.deviceId && !ownsDevice(input.deviceId))) {
          return null;
        }

        const row: ConsentRecord = {
          ...input,
          tenantId,
          accountId: input.accountId ?? null,
          deviceId: input.deviceId ?? null,
          consentId: nextId('consent'),
          createdAt: now(),
        };
        store.consent.push(row);
        return row;
      },
      async latest(action: string) {
        return (
          store.consent
            .filter((record) => record.tenantId === tenantId && record.action === action)
            .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0] ?? null
        );
      },
    },
    nonces: {
      async recordReceipt(input: NonceInput) {
        if (!ownsDevice(input.deviceId)) {
          return null;
        }

        const existing = store.nonces.find(
          (nonce) =>
            nonce.tenantId === tenantId && nonce.deviceId === input.deviceId && nonce.deliveryId === input.deliveryId,
        );
        if (existing) {
          return { inserted: false, row: existing } as const;
        }

        const row: IngestionNonce = { ...input, tenantId, receivedAt: input.receivedAt ?? now() };
        store.nonces.push(row);
        return { inserted: true, row } as const;
      },
      async findReceipt(deliveryId: string, deviceId: string) {
        return (
          store.nonces.find(
            (nonce) => nonce.tenantId === tenantId && nonce.deviceId === deviceId && nonce.deliveryId === deliveryId,
          ) ?? null
        );
      },
    },
  };
};
