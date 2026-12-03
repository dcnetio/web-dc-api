// Keep the retention boundary aligned with dcnode: 30 days at 6 seconds/block.
export const STORAGE_RETENTION_BLOCKS = 14400 * 30;

export type StorageSubscriptionStatus = "active" | "grace" | "expired";

export function getStorageSubscriptionStatus(
  expireNumber: number,
  blockHeight: number,
): StorageSubscriptionStatus {
  if (!Number.isSafeInteger(expireNumber) || expireNumber < 0 ||
      !Number.isSafeInteger(blockHeight) || blockHeight <= 0) {
    const error = new Error("无法确认存储有效期，请稍后重试");
    error.name = "StorageStatusUnavailable";
    throw error;
  }
  if (expireNumber >= blockHeight) return "active";
  // dcnode allows cleanup only AFTER this height, including the boundary in grace.
  return blockHeight > expireNumber + STORAGE_RETENTION_BLOCKS ? "expired" : "grace";
}

export function assertStorageLoginAllowed(status: StorageSubscriptionStatus): void {
  if (status === "expired") {
    const error = new Error("存储服务到期已超过30天，数据可能已被清理，无法登录");
    error.name = "StorageRetentionExpired";
    throw error;
  }
}
