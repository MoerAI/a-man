export type RecordDeliveryInput = {
  deviceId: string;
  deliveryId: string;
  receivedAt: Date;
  expiresAt: Date;
};

export type RecordDelivery = (delivery: RecordDeliveryInput) => boolean | Promise<boolean>;

export type MemoryReplayStore = {
  recordDelivery: RecordDelivery;
  clear: () => void;
  size: () => number;
};

export function createMemoryReplayStore(): MemoryReplayStore {
  const deliveryExpirations = new Map<string, number>();

  const cleanupExpiredDeliveries = (receivedAt: Date) => {
    const receivedAtMs = receivedAt.getTime();

    for (const [key, expiresAtMs] of deliveryExpirations) {
      if (expiresAtMs <= receivedAtMs) {
        deliveryExpirations.delete(key);
      }
    }
  };

  const recordDelivery: RecordDelivery = ({ deviceId, deliveryId, receivedAt, expiresAt }) => {
    cleanupExpiredDeliveries(receivedAt);

    const key = `${deviceId}\u0000${deliveryId}`;
    const existingExpiration = deliveryExpirations.get(key);
    if (existingExpiration !== undefined && existingExpiration > receivedAt.getTime()) {
      return false;
    }

    deliveryExpirations.set(key, expiresAt.getTime());
    return true;
  };

  return {
    recordDelivery,
    clear: () => deliveryExpirations.clear(),
    size: () => deliveryExpirations.size,
  };
}

const defaultReplayStore = createMemoryReplayStore();

export const recordDelivery = defaultReplayStore.recordDelivery;
