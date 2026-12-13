import { useEffect, useMemo, useRef, useState } from "react";
import {
  resolveVaultDisplayStatus,
  shouldBumpDataFolderEpoch,
  dataFolderGoneRpcError,
} from "../domain";
import type {
  AppSettingsConfig,
  DataFolderListView,
  DeviceInfo,
  DeviceRegistry,
  SystemInfoSnapshot,
  TooNewFile,
  VaultGroup,
  VaultListItem,
  DataFolderResolveResult,
} from "../domain";
import type { DeviceService, DataFolderService } from "../services";

export type SystemInfoAppVersion = NonNullable<SystemInfoSnapshot["app"]>;

export interface UseSystemInfoDataOptions {
  open: boolean;
  vaults: readonly VaultListItem[];
  groups: readonly VaultGroup[];
  settings: AppSettingsConfig;
  dataFolderService: DataFolderService;
  deviceService: DeviceService;
  /** Display metadata of the active data folder. */
  deviceRegistry: DeviceRegistry;
  /** The files a newer Upriv wrote, as core's latest answer carried them (`useTooNewFiles`). */
  tooNew: readonly TooNewFile[];
  getVersion: () => Promise<SystemInfoAppVersion> | SystemInfoAppVersion;
  /** Effective list show-hidden (persisted always-show or session). */
  showHiddenVaults?: boolean;
}

/** What core answers, each part on its own; `null` until it lands. */
interface ReadParts {
  app: SystemInfoAppVersion | null;
  device: DeviceInfo | null;
  root: DataFolderResolveResult | null;
  dataFolderList: DataFolderListView | null;
  /** `"measuring"` until it lands, `null` when the measure failed. */
  dataFolderBytes: number | null | "measuring";
  /** `"reading"` until they land, `null` when the listing failed. */
  quarantinedFiles: readonly string[] | null | "reading";
}

const NOTHING_READ: ReadParts = {
  app: null,
  device: null,
  root: null,
  dataFolderList: null,
  dataFolderBytes: "measuring",
  quarantinedFiles: "reading",
};

/** The walk of the data folder each service runs now, while it runs. */
const measuring = new WeakMap<DataFolderService, Promise<number>>();

/**
 * The size of the data folder in use. A walk of every file is slow on a slow
 * drive, so a window opened again while one runs joins it instead of starting
 * another beside it on core's folder lane.
 */
function measureDataFolder(service: DataFolderService): Promise<number> {
  const running = measuring.get(service);
  if (running) return running;
  const walk = service.size().finally(() => measuring.delete(service));
  measuring.set(service, walk);
  return walk;
}

/**
 * System Info: the settings and the list show at once, and each part read
 * from core fills its rows as it lands, so a slow data folder never holds
 * the version or the device back.
 */
export function useSystemInfoData({
  open,
  vaults,
  groups,
  settings,
  dataFolderService,
  deviceService,
  deviceRegistry,
  tooNew,
  getVersion,
  showHiddenVaults = false,
}: UseSystemInfoDataOptions) {
  const [read, setRead] = useState<ReadParts>(NOTHING_READ);
  const [loadFailure, setLoadFailure] = useState<unknown>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /** Read when the window loads: a locale change does not read everything again. */
  const localeRef = useRef(settings.ui.locale);
  localeRef.current = settings.ui.locale;

  const visibleVaults = vaults.filter((vault) => !vault.hidden);
  const vaultsTotal = visibleVaults.length;
  // List-session inventory: `open` only. Renderer `closing` means flush may
  // still be in flight in core, but Info "open" is the list badge, not a live
  // core probe — do not count closing as open.
  const vaultsOpen = visibleVaults.filter(
    (vault) => resolveVaultDisplayStatus(vault) === "open",
  ).length;
  const groupsTotal = groups.filter((group) => !group.hidden).length;
  const lastOpenedRaw = settings.app.last_opened_vault ?? "";
  const lastOpenedIsHidden = vaults.some(
    (vault) => vault.id === lastOpenedRaw && Boolean(vault.hidden),
  );
  const lastOpenedVault = lastOpenedIsHidden && !showHiddenVaults ? "" : lastOpenedRaw;

  // StrictMode remounts in development — `cancelled` drops the stale reads.
  useEffect(() => {
    if (!open) {
      setRead(NOTHING_READ);
      setLoadFailure(null);
      return;
    }
    let cancelled = false;
    setLoadFailure(null);
    const land = (patch: Partial<ReadParts>) => {
      if (!cancelled) setRead((current) => ({ ...current, ...patch }));
    };
    const fail = (error: unknown) => {
      if (!cancelled) setLoadFailure(error);
    };
    void Promise.resolve()
      .then(getVersion)
      .then((app) => land({ app }), fail);
    deviceService.info().then((device) => land({ device }), fail);
    dataFolderService.resolve({ bootstrap: { locale: localeRef.current } }).then((root) => {
      land({ root });
      if (root.status !== "found") fail(dataFolderGoneRpcError());
    }, fail);
    dataFolderService.list().then((dataFolderList) => land({ dataFolderList }), fail);
    // Its row alone shows the failure, a dash: a data folder gone is the
    // resolve's to report.
    measureDataFolder(dataFolderService).then(
      (dataFolderBytes) => land({ dataFolderBytes }),
      () => land({ dataFolderBytes: null }),
    );
    dataFolderService.quarantinedFiles().then(
      (quarantinedFiles) => land({ quarantinedFiles }),
      () => land({ quarantinedFiles: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [open, dataFolderService, deviceService, getVersion, loadAttempt]);

  // A data folder gone shows nothing of it: the window reports and closes.
  const gone = loadFailure !== null && shouldBumpDataFolderEpoch(loadFailure);
  const snapshot = useMemo<SystemInfoSnapshot | null>(
    () =>
      open && !gone
        ? {
            ...read,
            deviceRegistry,
            tooNew,
            inventory: { vaultsTotal, vaultsOpen, groupsTotal },
            ui: settings.ui,
            passwords: settings.passwords,
            logging: settings.logging,
            unlockedFolders: settings.unlocked_folders,
            backups: settings.backups,
            lastOpenedVault,
          }
        : null,
    [
      open,
      gone,
      read,
      deviceRegistry,
      tooNew,
      vaultsTotal,
      vaultsOpen,
      groupsTotal,
      settings.ui,
      settings.passwords,
      settings.logging,
      settings.unlocked_folders,
      settings.backups,
      lastOpenedVault,
    ],
  );

  return {
    snapshot,
    loadError: loadFailure !== null,
    loadFailure,
    retryLoad: () => {
      setRead(NOTHING_READ);
      setLoadAttempt((n) => n + 1);
    },
  };
}
