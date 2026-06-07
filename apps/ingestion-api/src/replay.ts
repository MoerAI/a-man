import { type RecordDelivery } from 'hmac';
import { type TenantScopedStore, withTenant } from 'db';

export function createDbReplayRecorder(store: TenantScopedStore, tenantIdByDeviceId?: (deviceId: string) => string | null): RecordDelivery {
  return async (delivery) => {
    const tenantId = tenantIdByDeviceId?.(delivery.deviceId) ?? findTenantIdForDevice(store, delivery.deviceId);
    if (!tenantId) {
      return false;
    }

    const receipt = await withTenant(store, tenantId, () => delivery.receivedAt).nonces.recordReceipt({
      deliveryId: delivery.deliveryId,
      deviceId: delivery.deviceId,
      receivedAt: delivery.receivedAt,
      expiresAt: delivery.expiresAt,
    });

    return receipt?.inserted === true;
  };
}

function findTenantIdForDevice(store: TenantScopedStore, deviceId: string): string | null {
  return store.devices.find((device) => device.deviceId === deviceId)?.tenantId ?? null;
}
