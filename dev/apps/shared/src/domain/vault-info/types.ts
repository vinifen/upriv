import type { BackupFolder, BackupFolderRead } from "../backups";
import type { DeviceRegistry } from "../device";
import type { UnlockedFolderInfo } from "../folder-lists";
import type { DateFormat } from "../format/datetime";
import type { TooNewFile } from "../too-new";
import type { VaultKeyStatus } from "../vault/keyChanges";
import type { VaultListItem } from "../vault-list";
import type { KdfCost, VaultSettings } from "../vault-settings";
import type { VaultErasingUsage } from "./diskUsage";

/** What the vault takes on the disk. */
export interface VaultInfoSizes {
  /** Regular-file bytes in `store/`. `null` when that measurement did not run. */
  storeBytes: number | null | "measuring";
  /** Regular-file bytes in `unclaimed/`, measured with `storeBytes`. */
  unclaimedBytes: number | null | "measuring";
  /** About what the vault's files hold, as core last recorded it. */
  filesBytes: number | null | "measuring";
  /** What waits in the waiting folder for its overwrite, measured with `storeBytes`. */
  erasing: VaultErasingUsage | null | "measuring";
}

/** Where the vault's files sit in the data folder, as shown and as the file manager opens them. */
export interface VaultInfoPaths {
  storePath: string;
  backupsPath: string;
  /** Where the system file manager opens `storePath` (`dataFolderOpenPath`). */
  storeOpenPath: string;
  backupsOpenPath: string;
}

/**
 * What Vault Info shows. The list row is known at once; each part read from
 * core fills its rows as it lands (`"reading"`, `"measuring"`, or `null`
 * while read, as each field says), so a slow one never holds the others.
 */
export interface VaultInfoSnapshot {
  vault: VaultListItem;
  /** `vault_settings.toml`; `"reading"` while it is read, `null` when it could not be. */
  settings: VaultSettings | null | "reading";
  /** The unlock effort the header states; `null` when it does not read. */
  kdf: KdfCost | null;
  groupName: string | null;
  /** True when the vault’s current group is hidden (locks the vault hidden switch). */
  groupHidden: boolean;
  /** Where its next backup goes; `"reading"` while it is asked, `null` when it cannot be told. */
  backupFolderInUse: BackupFolder | null | "reading";
  /** The folders asked for its backups (`readBackupFolders`); `null` while they are read. */
  backupFolders: readonly BackupFolderRead[] | null;
  sizes: VaultInfoSizes;
  /** The vault's unlocked folder on this device; `null` while it is read. */
  unlockedFolder: UnlockedFolderInfo | null;
  /**
   * Where an open vault's keys stand; `null` while it has no open session or
   * the answer did not come, `"reading"` while it is read.
   */
  keyStatus: VaultKeyStatus | null | "reading";
  /** `null` while the data folder in use is read. */
  paths: VaultInfoPaths | null;
  /**
   * The vault's files renamed aside because they did not parse:
   * `"reading"` while listed, `null` when the listing failed.
   */
  quarantinedFiles: readonly string[] | null | "reading";
  /** The files a newer Upriv wrote, as core's latest answer carried them. */
  tooNew: readonly TooNewFile[];
  dateFormat: DateFormat;
  /** Display metadata of the active data folder. */
  deviceRegistry: DeviceRegistry;
}
