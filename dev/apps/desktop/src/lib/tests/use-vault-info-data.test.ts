/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  type DateFormat,
  type FolderListService,
  type UnlockedFolderInfo,
  type BackupFolderListing,
  type VaultDiskUsage,
  type VaultKeyStatus,
  type VaultListItem,
  type DataFolderResolveResult,
  type DataFolderService,
  type VaultSecurityService,
  type VaultService,
  type VaultSettings,
} from "@upriv/shared";
import { useVaultInfoData } from "@upriv/shared/react";
import { backupEntry, backupFolderCalls, defaultFolder } from "./backupStubs";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const vault: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted",
  lastAccessedWhen: "—",
  lastAccessedAt: "2026-01-01T00:00:00.000Z",
};

const DATE_FORMAT: DateFormat = { locale: "en", timeFormat: "24h", dateOrder: "day" };

const backup = backupEntry("20260528120000", { sizeBytes: 10 });

const FOUND: DataFolderResolveResult = {
  status: "found",
  rootPath: "/data",
  source: "default",
  choice: { kind: "fixed", choice: "default" },
  switch: null,
  awaiting: false,
  fileNotices: [],
  tooNew: [],
};

function renderInfo(shown: VaultListItem = vault) {
  const settings = deferred<VaultSettings | null>();
  const root = deferred<DataFolderResolveResult>();
  const backups = deferred<BackupFolderListing>();
  const diskUsage = deferred<VaultDiskUsage | null>();
  const unlocked = deferred<UnlockedFolderInfo>();
  const keys = deferred<VaultKeyStatus | null>();
  const quarantined = deferred<string[]>();
  const listedFor: (string | undefined)[] = [];
  const vaultService = {
    getSettings: () => settings.promise,
    diskUsage: () => diskUsage.promise,
  } as unknown as VaultService;
  const backupService = {
    ...backupFolderCalls([defaultFolder([])]),
    listFolder: () => backups.promise,
  };
  const dataFolderService = {
    resolve: () => root.promise,
    quarantinedFiles: (vaultId?: string) => {
      listedFor.push(vaultId);
      return quarantined.promise;
    },
  } as unknown as DataFolderService;
  const folderListService = {
    unlockedFolderInfo: () => unlocked.promise,
  } as unknown as FolderListService;
  const securityService = { keyStatus: () => keys.promise } as unknown as VaultSecurityService;
  const hook = renderHook(() =>
    useVaultInfoData({
      vault: shown,
      open: true,
      groups: [],
      dateFormat: DATE_FORMAT,
      vaultService,
      backupService,
      dataFolderService,
      folderListService,
      securityService,
      deviceRegistry: {},
      tooNew: [],
      fallbackDataFolderBase: "/data",
    }),
  );
  return { ...hook, settings, root, backups, diskUsage, unlocked, keys, quarantined, listedFor };
}

describe("useVaultInfoData", () => {
  it("shows the list row at once, before any read lands", () => {
    const { result } = renderInfo();
    expect(result.current.snapshot?.vault).toBe(vault);
    expect(result.current.snapshot?.settings).toBe("reading");
    expect(result.current.snapshot?.paths).toBeNull();
    expect(result.current.snapshot?.backupFolderInUse).toBe("reading");
    expect(result.current.snapshot?.backupFolders).toBeNull();
    expect(result.current.snapshot?.unlockedFolder).toBeNull();
    expect(result.current.snapshot?.sizes.storeBytes).toBe("measuring");
    expect(result.current.snapshot?.sizes.unclaimedBytes).toBe("measuring");
    expect(result.current.snapshot?.sizes.filesBytes).toBe("measuring");
  });

  it("fills the settings and the data folder's paths each as it lands", async () => {
    const { result, settings, root } = renderInfo();
    await act(async () => root.resolve(FOUND));
    expect(result.current.snapshot?.paths?.storeOpenPath).toBe("/data/.upriv/vaults/notes/store");
    expect(result.current.snapshot?.settings).toBe("reading");

    const read = { vault: { display_name: "Notes" } } as unknown as VaultSettings;
    await act(async () => settings.resolve(read));
    expect(result.current.snapshot?.settings).toBe(read);
  });

  it("drops the snapshot when the data folder is gone", async () => {
    const { result, root } = renderInfo();
    await act(async () =>
      root.resolve({
        status: "choice_failed",
        choice: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
        reason: "missing",
        ended: [],
        fileNotices: [],
        tooNew: [],
      }),
    );
    expect(result.current.snapshot).toBeNull();
    expect(result.current.loadFailure).toMatchObject({ code: "data_folder_not_found" });
  });

  it("fills in each slow value as it lands", async () => {
    const { result, backups, diskUsage, unlocked } = renderInfo();
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    const { folder: dataFolder, listing } = defaultFolder([backup]);
    // Known before any folder says what it holds.
    await waitFor(() => expect(result.current.snapshot?.backupFolderInUse).toEqual(dataFolder));
    expect(result.current.snapshot?.backupFolders).toBeNull();
    await act(async () => backups.resolve(listing));
    expect(result.current.snapshot?.backupFolders).toEqual([
      { folder: dataFolder, listing, error: null, reading: false },
    ]);
    expect(result.current.snapshot?.sizes.storeBytes).toBe("measuring");

    const folder: UnlockedFolderInfo = {
      choice: { kind: "fixed", choice: "inherit" },
      path: "/data/upriv-unlocked/Notes",
      mounted: false,
    };
    await act(async () => unlocked.resolve(folder));
    expect(result.current.snapshot?.unlockedFolder).toEqual(folder);

    expect(result.current.snapshot?.sizes.erasing).toBe("measuring");
    await act(async () =>
      diskUsage.resolve({
        storeBytes: 2048,
        unclaimedBytes: 64,
        filesBytes: 1500,
        erasing: { items: 2, bytes: 300 },
      }),
    );
    expect(result.current.snapshot?.sizes.storeBytes).toBe(2048);
    expect(result.current.snapshot?.sizes.unclaimedBytes).toBe(64);
    expect(result.current.snapshot?.sizes.filesBytes).toBe(1500);
    expect(result.current.snapshot?.sizes.erasing).toEqual({ items: 2, bytes: 300 });
  });

  it("says a folder of backups failed, and keeps the others", async () => {
    const { result, backups } = renderInfo();
    await act(async () => backups.reject(new Error("io_error")));
    expect(result.current.loadError).toBe(true);
    expect(result.current.snapshot?.backupFolders).toMatchObject([{ listing: null }]);
  });

  it("lists the vault's files renamed aside on its own, a failure as a dash", async () => {
    const { result, quarantined, listedFor } = renderInfo();
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    expect(listedFor).toEqual(["notes"]);
    expect(result.current.snapshot?.quarantinedFiles).toBe("reading");
    await act(async () => quarantined.resolve(["vault_settings.toml.corrupt.20261211120000"]));
    expect(result.current.snapshot?.quarantinedFiles).toEqual([
      "vault_settings.toml.corrupt.20261211120000",
    ]);

    const failed = renderInfo();
    await act(async () => failed.quarantined.reject(new Error("unreadable")));
    expect(failed.result.current.snapshot?.quarantinedFiles).toBeNull();
    expect(failed.result.current.loadError).toBe(false);
  });

  it("reads the key status of an open vault only", async () => {
    const closed = renderInfo();
    await waitFor(() => expect(closed.result.current.snapshot).not.toBeNull());
    expect(closed.result.current.snapshot?.keyStatus).toBeNull();

    const open = renderInfo({ ...vault, session: "open" });
    await waitFor(() => expect(open.result.current.snapshot).not.toBeNull());
    expect(open.result.current.snapshot?.keyStatus).toBe("reading");
    const status: VaultKeyStatus = {
      filesWaiting: 3,
      keyCopiesDue: true,
      keyCopiesUpdating: false,
    };
    await act(async () => open.keys.resolve(status));
    expect(open.result.current.snapshot?.keyStatus).toEqual(status);
  });
});
