import { describe, expect, it } from "vitest";
import type { InfoTranslate } from "../../info";
import { formatIsoDate, type DateFormat } from "../../format/datetime";
import { vaultListItemFixture } from "../../vault-list/tests/fixtures";
import { vaultSettingsFixture } from "../../vault-settings/tests/fixtures";
import type { BackupFolderRead, VaultBackupDeleting, VaultBackupEntry } from "../../backups";
import {
  backupFixture,
  backupFolderFixture,
  deletingFixture,
  folderReadFixture,
} from "../../backups/tests/fixtures";
import { buildVaultInfoSections } from "../build";
import type { VaultInfoSnapshot } from "../types";

const t: InfoTranslate = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key);

const EN: DateFormat = { locale: "en", timeFormat: "24h", dateOrder: "day" };

function entry(fileName: string, createdAt: string, sizeBytes: number): VaultBackupEntry {
  const stamp = fileName.slice(0, 14);
  return backupFixture(`data/rotating/${fileName}`, { stamp, createdAt, sizeBytes });
}

const DATA = backupFolderFixture("data", { path: "/data/upriv-backups/notes" });

/** The default folder, holding `entries`. */
function dataFolder(
  entries: VaultBackupEntry[],
  deleting: VaultBackupDeleting[] = [],
): BackupFolderRead {
  return folderReadFixture(DATA, { entries, deleting });
}

function snapshot(overrides: Partial<VaultInfoSnapshot> = {}): VaultInfoSnapshot {
  return {
    vault: vaultListItemFixture({
      id: "notes",
      displayName: "Notes",
      session: "open",
    }),
    settings: vaultSettingsFixture(),
    kdf: { memoryMib: 1536, passes: 4 },
    groupName: "Work",
    groupHidden: false,
    backupFolderInUse: DATA,
    backupFolders: [
      dataFolder([
        entry("20260528120000-notes.zip", "2026-05-28T12:00:00.000Z", 10),
        entry("20260529120000-notes.zip", "2026-05-29T09:00:00.000Z", 20),
      ]),
    ],
    sizes: {
      storeBytes: 2048,
      unclaimedBytes: 0,
      filesBytes: 1024,
      erasing: { items: 0, bytes: 0 },
    },
    unlockedFolder: {
      choice: { kind: "row", number: 1, place: 1, name: "SSD", path: "/mnt/SSD" },
      path: "/mnt/ssd/upriv-unlocked/Notes",
      mounted: true,
    },
    keyStatus: { filesWaiting: 0, keyCopiesDue: false, keyCopiesUpdating: false },
    paths: {
      storePath: "/data/.upriv/vaults/notes/store",
      backupsPath: "/data/upriv-backups/notes",
      storeOpenPath: "/data/.upriv/vaults/notes/store",
      backupsOpenPath: "/data/upriv-backups/notes",
    },
    quarantinedFiles: [],
    tooNew: [],
    dateFormat: EN,
    deviceRegistry: {},
    ...overrides,
  };
}

function field(
  sections: ReturnType<typeof buildVaultInfoSections>,
  id: string,
): string | undefined {
  return sections.flatMap((section) => section.fields).find((entry) => entry.id === id)?.value;
}

describe("buildVaultInfoSections", () => {
  it("emits identity, status, storage, unlocked folder, crypto, settings, backups", () => {
    const sections = buildVaultInfoSections(snapshot(), t);
    expect(sections.map((section) => section.id)).toEqual([
      "identity",
      "status",
      "storage",
      "unlocked_folder",
      "crypto",
      "settings",
      "backups",
    ]);
    expect(field(sections, "storage_mode")).toBe("modal.storage.option.encrypted");
    expect(sections.flatMap((section) => section.fields).map((entry) => entry.id)).not.toContain(
      "plain_files",
    );
    expect(field(sections, "kdf_memory")).toBe('vault.kdf.memory_gib:{"n":"1.5"}');
    expect(field(sections, "kdf_passes")).toBe("4");
    expect(field(sections, "kdf_lanes")).toBe("4");
    expect(field(sections, "file_manager")).toBe("modal.info.value.eligible");
    expect(field(sections, "backup_when")).toBe("modal.vault_settings.option.backup.changed");
    expect(field(sections, "backup_keep_current")).toBe("modal.info.value.yes");
    expect(field(sections, "clipboard")).toBe('modal.info.value.clipboard_timed:{"minutes":"2"}');

    const offClipboard = buildVaultInfoSections(
      snapshot({
        settings: vaultSettingsFixture({ clipboard: { enabled: false, clear_minutes: 5 } }),
      }),
      t,
    );
    expect(field(offClipboard, "clipboard")).toBe("modal.info.value.clipboard_on_lock");
    expect(field(sections, "backup_count")).toBe("2");
    expect(field(sections, "backup_latest")).toBe("20260529120000-notes.zip");
    const tied = buildVaultInfoSections(
      snapshot({
        backupFolders: [
          dataFolder([
            entry("20260528120000-other.zip", "2026-05-28T12:00:00.000Z", 10),
            entry("20260528120000-notes.zip", "2026-05-28T12:00:00.000Z", 10),
          ]),
        ],
      }),
      t,
    );
    expect(field(tied, "backup_count")).toBe("2");
    expect(field(tied, "backup_latest")).toBe("20260528120000-notes.zip");
    // A zip whose delete did not finish is no backup: Info counts none of it.
    const settingAside = buildVaultInfoSections(
      snapshot({
        backupFolders: [
          dataFolder(
            [
              entry("20260528120000-notes.zip", "2026-05-28T12:00:00.000Z", 10),
              entry("20260529120000-notes.zip", "2026-05-29T09:00:00.000Z", 20),
            ],
            [deletingFixture("data/rotating/20260530120000-notes.zip", { sizeBytes: 500 })],
          ),
        ],
      }),
      t,
    );
    for (const id of ["backup_count", "backup_latest", "backup_total_size", "backup_folder_data"]) {
      expect(field(settingAside, id)).toBe(field(sections, id));
    }
    expect(field(sections, "group")).toBe("Work");
    expect(field(sections, "hidden")).toBe("modal.info.value.no");
    expect(field(sections, "hidden_locked_by_group")).toBe("modal.info.value.no");
    expect(field(sections, "last_accessed")).toBe(formatIsoDate("2026-06-01T12:00:00.000Z", EN));
    expect(field(sections, "last_accessed_at")).toBe("2026-06-01T12:00:00.000Z");
    expect(field(sections, "display_status")).toBe("vault.status.unlocked");
    const storage = sections.flatMap((section) => section.fields);
    expect(storage.find((entry) => entry.id === "store_path")?.openPath).toBe(
      "/data/.upriv/vaults/notes/store",
    );
    expect(storage.find((entry) => entry.id === "backups_path")?.openPath).toBe(
      "/data/upriv-backups/notes",
    );
  });

  it("shows the vault's unlocked folder on this device", () => {
    const sections = buildVaultInfoSections(snapshot(), t);
    expect(field(sections, "unlocked_folder_choice")).toBe("SSD");
    expect(field(sections, "unlocked_folder_path")).toBe("/mnt/ssd/upriv-unlocked/Notes");
    expect(field(sections, "unlocked_folder_mounted")).toBe("modal.info.value.yes");
    expect(field(sections, "unlocked_folder_when_encrypted")).toBe(
      "modal.info.value.encrypted_switch.inherit",
    );
    const plain = buildVaultInfoSections(
      snapshot({ vault: vaultListItemFixture({ storageMode: "plain_text" }) }),
      t,
    );
    expect(field(plain, "unlocked_folder_mounted")).toBeUndefined();
  });

  it("keeps session and display_status on Closing together", () => {
    const sections = buildVaultInfoSections(
      snapshot({ vault: vaultListItemFixture({ id: "notes", session: "closing" }) }),
      t,
    );
    expect(field(sections, "display_status")).toBe("vault.status.locking");
    expect(field(sections, "session")).toBe("modal.info.value.session.closing");
    expect(field(sections, "file_manager")).toBe("modal.info.value.not_eligible");
  });

  it("labels a closing vault in its backup phase as backing up", () => {
    const sections = buildVaultInfoSections(
      snapshot({ vault: vaultListItemFixture({ id: "notes", session: "open" }) }),
      t,
      { closingVaultIds: ["notes"], backingUpVaultIds: ["notes"] },
    );
    expect(field(sections, "display_status")).toBe("vault.status.backing_up");
  });

  it("treats display_status open as file-manager eligible even if pipeline is empty", () => {
    const sections = buildVaultInfoSections(snapshot(), t);
    expect(field(sections, "file_manager")).toBe("modal.info.value.eligible");
  });

  it("does not label Closed while an open pipeline is in flight", () => {
    const sections = buildVaultInfoSections(
      snapshot({ vault: vaultListItemFixture({ id: "notes", session: null }) }),
      t,
      { openingVaultIds: ["notes"] },
    );
    expect(field(sections, "display_status")).toBe("vault.status.unlocking");
    expect(field(sections, "session")).toBe("modal.info.value.session.none");
  });

  it("labels queued FIFO jobs as queued", () => {
    const sections = buildVaultInfoSections(
      snapshot({ vault: vaultListItemFixture({ id: "notes", session: null }) }),
      t,
      { queuedVaultIds: ["notes"] },
    );
    expect(field(sections, "display_status")).toBe("vault.status.queued");
  });

  it("shows the keys and, while open, the files that wait and the key copies", () => {
    const open = buildVaultInfoSections(
      snapshot({
        vault: vaultListItemFixture({
          id: "notes",
          session: "open",
          keyCount: 3,
          passwordChange: "unfinished",
        }),
        keyStatus: { filesWaiting: 7, keyCopiesDue: true, keyCopiesUpdating: false },
      }),
      t,
    );
    expect(field(open, "key_count")).toBe("3");
    expect(field(open, "password_change")).toBe("modal.info.value.password_change.unfinished");
    expect(field(open, "files_waiting")).toBe("7");
    expect(field(open, "key_copies")).toBe("modal.info.value.key_copies.due");
    const updating = buildVaultInfoSections(
      snapshot({ keyStatus: { filesWaiting: 0, keyCopiesDue: true, keyCopiesUpdating: true } }),
      t,
    );
    expect(field(updating, "key_copies")).toBe("modal.info.value.key_copies.updating");

    const closed = buildVaultInfoSections(
      snapshot({
        vault: vaultListItemFixture({ id: "notes", session: null, passwordChange: "pending" }),
        keyStatus: null,
      }),
      t,
    );
    expect(field(closed, "password_change")).toBe("modal.info.value.password_change.pending");
    expect(field(closed, "key_count")).toBe("—");
    expect(field(closed, "files_waiting")).toBeUndefined();
    expect(field(closed, "key_copies")).toBeUndefined();
  });

  it("labels a delete and the closed-vault work", () => {
    const deleting = snapshot({
      vault: vaultListItemFixture({ id: "notes", session: "deleting", deleteUnfinished: true }),
      keyStatus: null,
    });
    const sections = buildVaultInfoSections(deleting, t);
    expect(field(sections, "session")).toBe("modal.info.value.session.deleting");
    expect(field(sections, "display_status")).toBe("vault.status.delete_unfinished");
  });

  it("labels export and the password and Unlock effort changes on the closed vault", () => {
    const vault = snapshot({ vault: vaultListItemFixture({ id: "notes", session: null }) });
    expect(
      field(buildVaultInfoSections(vault, t, { exportingVaultIds: ["notes"] }), "display_status"),
    ).toBe("vault.status.exporting");
    expect(
      field(
        buildVaultInfoSections(vault, t, { passwordChangeVaultIds: ["notes"] }),
        "display_status",
      ),
    ).toBe("vault.status.changing_password");
    expect(
      field(buildVaultInfoSections(vault, t, { kdfChangeVaultIds: ["notes"] }), "display_status"),
    ).toBe("vault.status.changing_kdf");
  });

  it("falls back when settings and kdf are missing", () => {
    const sections = buildVaultInfoSections(
      snapshot({
        settings: null,
        kdf: null,
        groupName: null,
        backupFolders: [],
        vault: vaultListItemFixture({ session: null }),
      }),
      t,
    );
    expect(field(sections, "settings_unavailable")).toBe("—");
    expect(field(sections, "kdf_memory")).toBe("—");
    expect(field(sections, "kdf_passes")).toBe("—");
    // Every vault has 4 lanes, read or not.
    expect(field(sections, "kdf_lanes")).toBe("4");
    expect(field(sections, "file_manager")).toBe("modal.info.value.not_eligible");
    expect(field(sections, "backup_latest")).toBe("—");
  });

  it("shows an em dash when the sizes are unknown", () => {
    const sections = buildVaultInfoSections(
      snapshot({
        sizes: {
          storeBytes: null,
          unclaimedBytes: null,
          filesBytes: null,
          erasing: null,
        },
      }),
      t,
    );
    expect(field(sections, "store_size")).toBe("—");
  });

  it("shows each part it is still reading as loading, and the list row's values at once", () => {
    const base = snapshot();
    const sections = buildVaultInfoSections(
      {
        ...base,
        settings: "reading",
        paths: null,
        backupFolderInUse: "reading",
        backupFolders: null,
        unlockedFolder: null,
        keyStatus: "reading",
        sizes: { ...base.sizes, storeBytes: "measuring", filesBytes: "measuring" },
      },
      t,
    );
    const loading = (id: string) =>
      sections.flatMap((section) => section.fields).find((entry) => entry.id === id)?.loading;
    for (const id of [
      "store_path",
      "backups_path",
      "store_size",
      "files_size",
      "password_changed_at",
      "files_waiting",
      "unlocked_folder_choice",
      "unlocked_folder_path",
      "backup_enabled",
      "backup_folder_in_use",
      "backup_count",
      "backup_latest",
      "backup_total_size",
    ]) {
      expect(loading(id)).toBe(true);
    }
    expect(loading("display_name")).toBeUndefined();
    expect(field(sections, "display_name")).toBe(base.vault.displayName);
  });

  it("shows unclaimed data only for a vault that holds some", () => {
    const base = snapshot();
    expect(field(buildVaultInfoSections(base, t), "unclaimed_size")).toBeUndefined();
    const sections = buildVaultInfoSections(
      { ...base, sizes: { ...base.sizes, unclaimedBytes: 2048 } },
      t,
    );
    expect(field(sections, "unclaimed_size")).toBe("2.0 kB");
  });

  it("shows what waits to be erased only while something does", () => {
    const base = snapshot();
    expect(field(buildVaultInfoSections(base, t), "erasing")).toBeUndefined();
    for (const erasing of ["measuring", null] as const) {
      const sections = buildVaultInfoSections({ ...base, sizes: { ...base.sizes, erasing } }, t);
      expect(field(sections, "erasing")).toBeUndefined();
    }
    const sections = buildVaultInfoSections(
      { ...base, sizes: { ...base.sizes, erasing: { items: 3, bytes: 2048 } } },
      t,
    );
    expect(field(sections, "erasing")).toBe(
      `modal.info.value.erasing:${JSON.stringify({ count: 3, size: "2.0 kB" })}`,
    );
  });

  it("names the vault's files renamed aside, loading on its own while they are listed", () => {
    expect(field(buildVaultInfoSections(snapshot(), t), "renamed_files")).toBe(
      "modal.info.value.renamed_files_none",
    );
    const names = ["vault_settings.toml.corrupt.20261211120000", "persistence.json.corrupt.1"];
    expect(
      field(buildVaultInfoSections(snapshot({ quarantinedFiles: names }), t), "renamed_files"),
    ).toBe(t("modal.info.value.renamed_files", { count: 2, names: names.join(", ") }));
    const reading = buildVaultInfoSections(snapshot({ quarantinedFiles: "reading" }), t)
      .flatMap((section) => section.fields)
      .find((entry) => entry.id === "renamed_files");
    expect(reading?.loading).toBe(true);
    expect(
      field(buildVaultInfoSections(snapshot({ quarantinedFiles: null }), t), "renamed_files"),
    ).toBe("—");
  });

  it("names the files a newer Upriv wrote that the vault needs, both header files as one line", () => {
    expect(field(buildVaultInfoSections(snapshot(), t), "too_new_files")).toBe(
      "modal.info.value.too_new_files_none",
    );
    const header = { file: "header", vaultId: "notes", formatVersion: 2, readsUpTo: 1 } as const;
    const sections = buildVaultInfoSections(
      snapshot({
        tooNew: [
          { file: "persistence", vaultId: "notes", formatVersion: 3, readsUpTo: 1 },
          header,
          header,
          { file: "vault_settings", vaultId: "other", formatVersion: 2, readsUpTo: 1 },
          { file: "state", formatVersion: 2, readsUpTo: 1 },
        ],
      }),
      t,
    );
    expect(field(sections, "too_new_files")).toBe(
      [
        t("modal.info.value.too_new_file", { file: "persistence.json", version: 3, max: 1 }),
        t("modal.info.value.too_new_file", { file: "vault.header", version: 2, max: 1 }),
        t("modal.info.value.too_new_file", { file: "state.json", version: 2, max: 1 }),
      ].join("\n"),
    );
  });

  it("shows the overwriting mode and whether file sizes are hidden", () => {
    const settings = vaultSettingsFixture();
    settings.security = { ...settings.security, overwrite: "all", hide_sizes: false };
    const sections = buildVaultInfoSections(snapshot({ settings }), t);
    expect(field(sections, "overwrite")).toBe("modal.delete_mode.all.title");
    expect(field(sections, "hide_sizes")).toBe("modal.info.value.no");
    const reading = buildVaultInfoSections(snapshot({ settings: "reading" }), t);
    const loading = reading
      .flatMap((section) => section.fields)
      .find((one) => one.id === "overwrite");
    expect(loading?.loading).toBe(true);
  });

  it("says a cut-off import is not finished, and when it began, for that vault only", () => {
    const base = snapshot();
    expect(field(buildVaultInfoSections(base, t), "import_started_at")).toBeUndefined();
    const cut = {
      ...base,
      vault: { ...base.vault, session: "recovery" as const, importUnfinished: true },
      settings: {
        ...vaultSettingsFixture(),
        importing: { started_at: "2026-11-24T00:20:46.000Z" },
      },
    };
    const sections = buildVaultInfoSections(cut, t);
    expect(field(sections, "display_status")).toBe("vault.status.import_unfinished");
    expect(field(sections, "import_started_at")).not.toBe("—");
    const reading = buildVaultInfoSections({ ...cut, settings: "reading" }, t);
    expect(
      reading.flatMap((section) => section.fields).find((entry) => entry.id === "import_started_at")
        ?.loading,
    ).toBe(true);
  });

  it("names the backup folder in use and each folder that holds zips", () => {
    expect(field(buildVaultInfoSections(snapshot(), t), "backup_folder_in_use")).toBe(
      "folder_list.choice.default",
    );
    const usb = backupFolderFixture("f1", {
      path: "/mnt/usb/upriv-backups/notes",
      device: { id: "3f9c2a7d4e1b8c6f0a2d4e6f8a1b3c5d", system: "linux" },
    });
    const held = [entry("20260530120000-notes.zip", "2026-05-30T12:00:00.000Z", 5)];
    const sections = buildVaultInfoSections(
      snapshot({
        backupFolderInUse: usb,
        backupFolders: [dataFolder([]), folderReadFixture(usb, { entries: held })],
        deviceRegistry: {
          "3f9c2a7d4e1b8c6f0a2d4e6f8a1b3c5d": { system: "linux", number: 2, name: "Office" },
        },
      }),
      t,
    );
    const device = "Office";
    const named = `/mnt/usb/upriv-backups/notes · ${t("device.name", { device, tag: "3f9c2" })}`;
    expect(field(sections, "backup_folder_in_use")).toBe(named);
    expect(field(sections, "backup_folder_f1")).toBe(named);
    expect(field(sections, "backup_folder_data")).toBeUndefined();
    const row = sections
      .flatMap((section) => section.fields)
      .find((one) => one.id === "backup_folder_f1");
    expect(row?.openPath).toBe("/mnt/usb/upriv-backups/notes");
  });

  it("names the folder in use before the others answer, and a dash when it cannot be told", () => {
    const usb = backupFolderFixture("f1", { path: "/mnt/usb/upriv-backups/notes", device: null });
    const inUse = (backupFolderInUse: VaultInfoSnapshot["backupFolderInUse"]) =>
      field(
        buildVaultInfoSections(snapshot({ backupFolderInUse, backupFolders: null }), t),
        "backup_folder_in_use",
      );
    expect(inUse(usb)).toBe("/mnt/usb/upriv-backups/notes");
    expect(inUse(null)).toBe("—");
  });

  it("names the paths core answers as the app names them, and opens them as they are", () => {
    const card = backupFolderFixture("f1", {
      path: "/upriv-saf-root/Card/upriv-backups/notes",
      device: null,
    });
    const sections = buildVaultInfoSections(
      snapshot({
        backupFolderInUse: card,
        unlockedFolder: {
          choice: { kind: "fixed", choice: "beside_data_folder" },
          path: "/upriv-saf-root/upriv-unlocked/Notes",
          mounted: true,
        },
      }),
      t,
      {},
      (path) => path.replace("/upriv-saf-root", "Documents/Upriv"),
    );
    expect(field(sections, "backup_folder_in_use")).toBe(
      "Documents/Upriv/Card/upriv-backups/notes",
    );
    expect(field(sections, "unlocked_folder_path")).toBe("Documents/Upriv/upriv-unlocked/Notes");
    const row = sections
      .flatMap((section) => section.fields)
      .find((one) => one.id === "unlocked_folder_path");
    expect(row?.openPath).toBe("/upriv-saf-root/upriv-unlocked/Notes");
  });
});
