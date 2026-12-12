/** What a vault takes on disk (`vault_disk_usage`), in bytes of regular files. */
export interface VaultDiskUsage {
  /** In `store/`. */
  storeBytes: number;
  /** In `unclaimed/`: data no file of the vault names. */
  unclaimedBytes: number;
  /** About what the vault's files hold, as core last recorded it; `null` until it did. */
  filesBytes: number | null;
  /** In the waiting folder: what the vault let go of, which the next normal close overwrites. */
  erasing: VaultErasingUsage;
}

/** What waits in a vault's waiting folder for its overwrite. */
export interface VaultErasingUsage {
  items: number;
  bytes: number;
}

function isByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** A `vault_disk_usage` answer; null when it is not one. Counts it lacks read as zero. */
export function parseVaultDiskUsage(raw: unknown): VaultDiskUsage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { storeBytes, unclaimedBytes, filesBytes, erasingItems, erasingBytes } = raw as Record<
    string,
    unknown
  >;
  if (!isByteCount(storeBytes) || !isByteCount(unclaimedBytes)) return null;
  return {
    storeBytes,
    unclaimedBytes,
    filesBytes: isByteCount(filesBytes) ? filesBytes : null,
    erasing: {
      items: isByteCount(erasingItems) ? erasingItems : 0,
      bytes: isByteCount(erasingBytes) ? erasingBytes : 0,
    },
  };
}
