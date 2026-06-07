import { createHash, randomBytes } from 'node:crypto';

import type { Vault } from '../../crypto/src/vault';
import type { TenantScopedStore } from 'db';
import { withTenant } from 'db';
import { verify, type VerifyHeaders } from 'hmac';

const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
const SECRET_BYTES = 32;
const PAIRING_CODE_BYTES = 18;

export type DeviceTokenService = ReturnType<typeof createDeviceTokenService>;

export type CreateDeviceTokenServiceOptions = {
  readonly store: TenantScopedStore;
  readonly vault: Vault;
  readonly now?: () => Date;
  readonly pairingTtlMs?: number;
};

export type DeviceBinding = {
  readonly tenantId: string;
  readonly deviceId: string;
};

export type PairingCode = DeviceBinding & {
  readonly code: string;
  readonly expiresAt: Date;
};

export type IssueDeviceSecretInput = DeviceBinding & {
  readonly label: string;
};

export type IssuedDeviceSecret = DeviceBinding & {
  readonly secret: string;
};

export type VerifyDeviceTokenInput = {
  readonly tenantId: string;
  readonly deviceId?: string;
  readonly rawBody: string | Buffer;
  readonly headers: VerifyHeaders;
  readonly now?: () => number;
};

type PairingRecord = PairingCode & {
  readonly codeHash: string;
  readonly label: string;
};

export function createDeviceTokenService(options: CreateDeviceTokenServiceOptions) {
  const now = options.now ?? (() => new Date());
  const pairingTtlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS;
  const pairings = new Map<string, PairingRecord>();

  return {
    async createPairingCode(input: IssueDeviceSecretInput): Promise<PairingCode> {
      const code = randomToken('pair_', PAIRING_CODE_BYTES);
      const expiresAt = new Date(now().getTime() + pairingTtlMs);
      const record: PairingRecord = {
        ...input,
        code,
        codeHash: hashCode(code),
        expiresAt,
      };

      pairings.set(pairingKey(input.tenantId, input.deviceId), record);

      return { tenantId: input.tenantId, deviceId: input.deviceId, code, expiresAt };
    },

    async exchangePairingCode(input: DeviceBinding & { readonly code: string }): Promise<IssuedDeviceSecret> {
      const key = pairingKey(input.tenantId, input.deviceId);
      const record = pairings.get(key);

      if (!record || record.codeHash !== hashCode(input.code) || record.expiresAt <= now()) {
        throw new Error('Pairing code is invalid or expired');
      }

      pairings.delete(key);

      return this.issueDeviceSecret({ tenantId: input.tenantId, deviceId: input.deviceId, label: record.label });
    },

    async issueDeviceSecret(input: IssueDeviceSecretInput): Promise<IssuedDeviceSecret> {
      const secret = randomToken('dsec_', SECRET_BYTES);
      const encryptedHmacSecretRef = options.vault.encrypt(secret, input.tenantId);

      await withTenant(options.store, input.tenantId, now).devices.upsert({
        deviceId: input.deviceId,
        encryptedHmacSecretRef,
        label: input.label,
      });

      return { tenantId: input.tenantId, deviceId: input.deviceId, secret };
    },

    async verifyDeviceToken(input: VerifyDeviceTokenInput): Promise<boolean> {
      return verify(
        input.rawBody,
        input.headers,
        async (deviceId) => {
          if (input.deviceId && deviceId !== input.deviceId) {
            return null;
          }

          const device = await withTenant(options.store, input.tenantId, now).devices.get(deviceId);

          if (!device) {
            return null;
          }

          return options.vault.decrypt(device.encryptedHmacSecretRef, input.tenantId);
        },
        {
          now: input.now,
          recordDelivery: async (delivery) => {
            const receipt = await withTenant(options.store, input.tenantId, now).nonces.recordReceipt({
              deliveryId: delivery.deliveryId,
              deviceId: delivery.deviceId,
              receivedAt: delivery.receivedAt,
              expiresAt: delivery.expiresAt,
            });

            return receipt?.inserted ?? false;
          },
        },
      );
    },
  };
}

function randomToken(prefix: string, byteLength: number): string {
  return `${prefix}${randomBytes(byteLength).toString('base64url')}`;
}

function pairingKey(tenantId: string, deviceId: string): string {
  return `${tenantId}:${deviceId}`;
}

function hashCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}
