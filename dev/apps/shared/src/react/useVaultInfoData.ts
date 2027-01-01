import { useEffect, useMemo, useRef, useState } from "react";
import {
  shouldBumpDataFolderEpoch,
  dataFolderPathOf,
  dataFolderGoneRpcError,
  dataFolderOpenPath,
  dataFolderShownPath,
  BACKUPS_FOLDER_NAME,
  type BackupFolder,
  type BackupFolderRead,
  type DateFormat,
  type DeviceRegistry,
  type TooNewFile,
  type UnlockedFolderInfo,
  type VaultGroup,
  type VaultInfoPaths,
  type VaultInfoSnapshot,
  type VaultKeyStatus,
  type VaultListItem,
  type VaultInfoSizes,
  type VaultSettings,
} from "../domain";
import {
  readBackupFolders,
  type BackupFolderReader,
  type FolderListService,
  type DataFolderService,
  type VaultSecurityService,
  type VaultService,
} from "../services";

export interface UseVaultInfoDataOptions {
  vault: VaultListItem | null;
  open: boolean;
  groups: readonly VaultGroup[];
  dateFormat: DateFormat;
  vaultService: VaultService;
  backupService: BackupFolderReader;
  dataFolderService: DataFolderService;
  folderListService: FolderListService;
  securityService: VaultSecurityService;
  /** Display metadata of the active data folder. */
  deviceRegistry: DeviceRegistry;
  /** The files a newer Upriv wrote, as core's latest answer carried them (`useTooNewFiles`). */
  tooNew: readonly TooNewFile[];
  /**
   * Last-resort prefix when `data_folder_resolve` is not `found`
   * (pre-setup). Do not use this as the happy path.
   */
  fallbackDataFolderBase: string;
}

/** What core answers for one vault, each part on its own as it lands. */
interface ReadParts {
  vaultId: string;
  settings: VaultSettings | null | "reading";
  paths: VaultInfoPaths | null;
  backupFolderInUse: BackupFolder | null | "reading";
  /** `null` while they are read. */
  backupFolders: readonly BackupFolderRead[] | null;
  unlockedFolder: UnlockedFolderInfo | null;
  keyStatus: VaultKeyStatus | null | "reading";
  storeBytes: VaultInfoSizes["storeBytes"];
  unclaimedBytes: VaultInfoSizes["unclaimedBytes"];
  filesBytes: VaultInfoSizes["filesBytes"];
  erasing: VaultInfoSizes["erasing"];
  quarantinedFiles: VaultInfoSnapshot["quarantinedFiles"];
}

function nothingRead(vaultId: string): ReadParts {
  return {
    vaultId,
    settings: "reading",
    paths: null,
    backupFolderInUse: "reading",
    backupFolders: null,
    unlockedFolder: null,
    keyStatus: "reading",
    storeBytes: "measuring",
    unclaimedBytes: "measuring",
    filesBytes: "measuring",
    erasing: "measuring",
    quarantinedFiles: "reading",
  };
}

/**
 * Vault Info: what the list row knows shows at once, and each part read from
 * core (its settings, the data folder, the backups, the unlocked folder, the
 * keys, the sizes) fills its rows as it lands, so a big vault or a sleeping
 * drive never holds the others back.
 */
export function useVaultInfoData({
  vault,
  open,
  groups,
  dateFormat,
  vaultService,
  backupService,
  dataFolderService,
  folderListService,
  securityService,
  deviceRegistry,
  tooNew,
  fallbackDataFolderBase,
}: UseVaultInfoDataOptions) {
  const [read, setRead] = useState<ReadParts | null>(null);
  const [loadFailure, setLoadFailure] = useState<unknown>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /** Read when the window loads: a locale change does not read everything again. */
  const localeRef = useRef(dateFormat.locale);
  localeRef.current = dateFormat.locale;

  const vaultId = vault?.id ?? null;
  const group =
    vaultId == null ? undefined : groups.find((entry) => entry.vaults.includes(vaultId));
  const groupName = group?.displayName ?? null;
  const groupHidden = group?.hidden === true;

  // StrictMode remounts in development — `cancelled` drops the stale reads.
  // Key the reads on vault *fields* Info shows, not object identity (list refresh).
  useEffect(() => {
    if (!open || vault == null || vaultId == null) {
      setRead(null);
      setLoadFailure(null);
      return;
    }

    const current = vault;
    let cancelled = false;
    setLoadFailure(null);
    setRead((prev) => (prev?.vaultId === current.id ? prev : nothingRead(current.id)));

    const land = (patch: Partial<Omit<ReadParts, "vaultId">>) => {
      if (cancelled) return;
      setRead((prev) => (prev?.vaultId === current.id ? { ...prev, ...patch } : prev));
    };
    const fail = (error: unknown) => {
      if (!cancelled) setLoadFailure(error);
    };
    void readBackupFolders(backupService, current.id, (backupFolderInUse) =>
      land({ backupFolderInUse }),
    ).then((backupFolders) => {
      land({ backupFolders });
      const failed = backupFolders.find(({ error }) => error !== null);
      if (failed) fail(failed.error);
    }, fail);
    void folderListService
      .unlockedFolderInfo(current.id)
      .then((unlockedFolder) => land({ unlockedFolder }), fail);
    // Only an open session knows which files wait; a closed vault shows the
    // header's state alone.
    if (current.session === "open") {
      void securityService
        .keyStatus(current.id)
        .catch(() => null)
        .then((keyStatus) => land({ keyStatus }));
    } else {
      land({ keyStatus: null });
    }
    void vaultService
      .diskUsage(current.id)
      .catch(() => null)
      .then((usage) =>
        land({
          storeBytes: usage?.storeBytes ?? null,
          unclaimedBytes: usage?.unclaimedBytes ?? null,
          filesBytes: usage?.filesBytes ?? null,
          erasing: usage?.erasing ?? null,
        }),
      );
    void dataFolderService
      .quarantinedFiles(current.id)
      .catch(() => null)
      .then((quarantinedFiles) => land({ quarantinedFiles }));
    void vaultService.getSettings(current.id).then(
      (settings) => land({ settings: settings ?? null }),
      (error: unknown) => {
        land({ settings: null });
        fail(error);
      },
    );
    void dataFolderService
      .resolve({ initialSettings: { locale: localeRef.current } })
      .then((root) => {
        if (root.status !== "found") {
          fail(dataFolderGoneRpcError());
          return;
        }
        const base = dataFolderPathOf(root, fallbackDataFolderBase);
        const store = `.upriv/vaults/${current.id}/store`;
        const backups = `${BACKUPS_FOLDER_NAME}/${current.id}`;
        land({
          paths: {
            storePath: dataFolderShownPath(base, store),
            backupsPath: dataFolderShownPath(base, backups),
            storeOpenPath: dataFolderOpenPath(base, store),
            backupsOpenPath: dataFolderOpenPath(base, backups),
          },
        });
      }, fail);

    return () => {
      cancelled = true;
    };
  }, [
    open,
    vault,
    vaultId,
    vault?.session,
    vault?.storageMode,
    vault?.displayName,
    vault?.order,
    vault?.lastAccessedWhen,
    vault?.lastAccessedAt,
    vault?.hidden,
    vault?.kdf?.memoryMib,
    vault?.kdf?.passes,
    vault?.keyCount,
    vault?.passwordChange,
    vaultService,
    backupService,
    dataFolderService,
    folderListService,
    securityService,
    fallbackDataFolderBase,
    loadAttempt,
  ]);

  // A data folder gone shows nothing of it: the window reports and closes.
  const gone = loadFailure !== null && shouldBumpDataFolderEpoch(loadFailure);
  const snapshot = useMemo<VaultInfoSnapshot | null>(() => {
    if (!open || !vault || gone) return null;
    const landed = read?.vaultId === vault.id ? read : nothingRead(vault.id);
    return {
      vault,
      settings: landed.settings,
      kdf: vault.kdf ?? null,
      groupName,
      groupHidden,
      backupFolderInUse: landed.backupFolderInUse,
      backupFolders: landed.backupFolders,
      sizes: {
        storeBytes: landed.storeBytes,
        unclaimedBytes: landed.unclaimedBytes,
        filesBytes: landed.filesBytes,
        erasing: landed.erasing,
      },
      unlockedFolder: landed.unlockedFolder,
      keyStatus: landed.keyStatus,
      paths: landed.paths,
      quarantinedFiles: landed.quarantinedFiles,
      tooNew,
      dateFormat,
      deviceRegistry,
    };
  }, [open, vault, gone, read, groupName, groupHidden, dateFormat, deviceRegistry, tooNew]);

  return {
    snapshot,
    loadError: loadFailure !== null,
    loadFailure,
    retryLoad: () => {
      if (vaultId) setRead(nothingRead(vaultId));
      setLoadAttempt((n) => n + 1);
    },
  };
}
