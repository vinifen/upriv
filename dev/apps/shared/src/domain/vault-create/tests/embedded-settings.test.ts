import { describe, expect, it } from "vitest";
import { createEmptyCreateVaultDraft } from "../defaults";
import {
  applyEmbeddedVaultSettings,
  applyImportVaultName,
  parseEmbeddedVaultSettings,
  revertEmbeddedVaultSettings,
} from "../applyEmbeddedVaultSettings";
import type { CarriedVaultSettings } from "../applyEmbeddedVaultSettings";
import { kdfChoiceFromCost, kdfCostFromChoice } from "../../vault-settings";

function settings(patch: Partial<CarriedVaultSettings> = {}): CarriedVaultSettings {
  return {
    vault: {
      id: "notes",
      display_name: "Notes",
      order: 4,
      hidden: true,
    },
    storage: { mode: "encrypted", plain_files: "whole" },
    unlocked_folder: { when_encrypted: "on", confirm_changes: true },
    backup: {
      enabled: false,
      retention: "keep_all",
      keep_last: 3,
      skip_unchanged: false,
      keep_current: false,
    },
    security: {
      overwrite: "all",
      hide_sizes: false,
    },
    auto_close: {
      enabled: true,
      idle_minutes: 5,
      when_busy: "close",
    },
    clipboard: {
      enabled: false,
      clear_minutes: 10,
    },
    file_manager: { confirm_delete: false, confirm_suspicious_links: false },
    seven_zip: {
      encrypt_file_names: false,
      compression: "medium",
    },
    ...patch,
  };
}

describe("applyEmbeddedVaultSettings", () => {
  it("fills the draft and keeps a display name the user already changed", () => {
    const draft = {
      ...createEmptyCreateVaultDraft([]),
      source: "import" as const,
      importFileName: "Notes.7z",
      importFilePath: "/tmp/Notes.7z",
      displayName: "Renamed",
    };
    const snapshot = {
      ...draft,
      displayName: "Notes",
    };
    const next = applyEmbeddedVaultSettings(
      draft,
      { settings: settings(), kdf: { memoryMib: 2048, passes: 3 }, folderLists: null },
      snapshot,
    );
    expect(next.displayName).toBe("Renamed");
    expect(next.order).toBe(4);
    expect(next.hidden).toBe(true);
    expect(next.backup.retention).toBe("keep_all");
    expect(next.backup.skip_unchanged).toBe(false);
    expect(next.backup.keep_current).toBe(false);
    expect(next.security.overwrite).toBe("all");
    expect(next.security.hide_sizes).toBe(false);
    expect(next.clipboard).toEqual({ enabled: false, clear_minutes: 10 });
    expect(next.seven_zip.compression).toBe("medium");
    expect(next.file_manager.confirm_delete).toBe(false);
    expect(next.file_manager.confirm_suspicious_links).toBe(false);
    expect(kdfCostFromChoice(next.kdf)).toEqual({ memoryMib: 2048, passes: 3 });
    expect(next.kdf.memory.radio).toBeNull();
    expect(next.archiveKdf).toEqual({ memoryMib: 2048, passes: 3 });
    expect(next.groupMode).toBe("none");
    expect(next.storage.plain_files).toBe("whole");
  });

  it("keeps a backup retention the user already changed", () => {
    const snapshot = {
      ...createEmptyCreateVaultDraft([]),
      backup: {
        enabled: true,
        retention: "keep_all" as const,
        keep_last: 1,
        skip_unchanged: true,
        keep_current: true,
        devices: {},
      },
    };
    const draft = {
      ...snapshot,
      source: "import" as const,
      importFileName: "Notes.zip",
      backup: { ...snapshot.backup, retention: "keep_last" as const },
    };
    const next = applyEmbeddedVaultSettings(
      draft,
      { settings: settings(), kdf: { memoryMib: 1024, passes: 8 }, folderLists: null },
      snapshot,
    );
    expect(next.backup.retention).toBe("keep_last");
    expect(next.order).toBe(4);
    expect(next.archiveKdf).toEqual({ memoryMib: 1024, passes: 8 });
  });

  it("keeps an effort the user already changed", () => {
    const snapshot = {
      ...createEmptyCreateVaultDraft([]),
      source: "import" as const,
      importFileName: "Notes.7z",
      importFilePath: "/tmp/Notes.7z",
    };
    const typed = kdfChoiceFromCost({ memoryMib: 4096, passes: 2 });
    const next = applyEmbeddedVaultSettings(
      { ...snapshot, kdf: typed },
      { settings: settings(), kdf: { memoryMib: 1024, passes: 8 }, folderLists: null },
      snapshot,
    );
    expect(next.kdf).toEqual(typed);
  });

  it("keeps the draft's folder lists and lets go of the file's settings", () => {
    const devices = {
      ["b".repeat(32)]: {
        system: "windows" as const,
        selected: 1,
        next_number: 2,
        rows: [{ number: 1, name: "", path: "D:\\Backups" }],
      },
    };
    const empty = createEmptyCreateVaultDraft([]);
    const snapshot = {
      ...empty,
      backup: { ...empty.backup, devices },
      unlocked_folder: { ...empty.unlocked_folder, devices },
    };
    const applied = applyEmbeddedVaultSettings(
      snapshot,
      { settings: settings(), kdf: null, folderLists: null },
      snapshot,
    );
    expect(applied.backup.devices).toEqual(devices);
    expect(applied.backup.keep_last).toBe(3);
    expect(applied.unlocked_folder.devices).toEqual(devices);
    expect(applied.unlocked_folder.when_encrypted).toBe("on");

    const reverted = revertEmbeddedVaultSettings(applied, applied, snapshot);
    expect(reverted.backup).toEqual(snapshot.backup);
    expect(reverted.unlocked_folder).toEqual(snapshot.unlocked_folder);
  });

  it("reads no folder list from a file", () => {
    const carried = {
      ...settings(),
      backup: { ...settings().backup, devices: { ["c".repeat(32)]: { system: "linux" } } },
    };
    const parsed = parseEmbeddedVaultSettings({ settings: carried });
    expect(parsed?.settings.backup).not.toHaveProperty("devices");
    expect(parsed?.settings.unlocked_folder).not.toHaveProperty("devices");
  });

  it("does not change KDF for a store zip", () => {
    const draft = {
      ...createEmptyCreateVaultDraft([]),
      source: "import" as const,
      importKind: "backup" as const,
      importFileName: "20260528120000",
      importFilePath: "backup:notes/20260528120000",
      displayName: "Notes backup",
    };
    const next = applyEmbeddedVaultSettings(
      draft,
      { settings: settings(), kdf: { memoryMib: 2048, passes: 1 }, folderLists: null },
      draft,
    );
    expect(next.displayName).toBe("Notes backup");
    expect(next.kdf).toEqual(draft.kdf);
    expect(next.archiveKdf).toEqual({ memoryMib: 2048, passes: 1 });
  });

  it("leaves the name to the file's vault folder", () => {
    const draft = {
      ...createEmptyCreateVaultDraft([]),
      source: "import" as const,
      importKind: "file" as const,
      importFileName: "test-plain-text.zip",
      importFilePath: "/tmp/test-plain-text.zip",
      displayName: "test-plain-text",
    };
    const next = applyEmbeddedVaultSettings(
      draft,
      { settings: settings(), kdf: null, folderLists: null },
      draft,
    );
    expect(next.displayName).toBe("test-plain-text");
  });
});

describe("applyImportVaultName", () => {
  const draft = {
    ...createEmptyCreateVaultDraft([]),
    source: "import" as const,
    importKind: "file" as const,
    importFileName: "test-plain-text_2.zip",
    importFilePath: "/tmp/test-plain-text_2.zip",
    displayName: "test-plain-text_2",
  };

  it("names the vault after its folder, whatever the file is called", () => {
    expect(applyImportVaultName(draft, "test", draft, []).displayName).toBe("test");
  });

  it("suffixes a taken name", () => {
    expect(applyImportVaultName(draft, "Notes", draft, ["Notes"]).displayName).toBe("Notes 2");
  });

  it("keeps a name typed since the file was chosen", () => {
    const typed = { ...draft, displayName: "Mine" };
    expect(applyImportVaultName(typed, "test", draft, [])).toBe(typed);
  });

  it("leaves a vault made from a backup with its own name", () => {
    const backup = { ...draft, importKind: "backup" as const, displayName: "Notes backup" };
    expect(applyImportVaultName(backup, "Notes", backup, [])).toBe(backup);
  });
});

describe("parseEmbeddedVaultSettings", () => {
  it("reads a probe record's effort and drops one out of range", () => {
    expect(
      parseEmbeddedVaultSettings({ kdf: { memoryMib: 512, passes: 4 }, settings: settings() })?.kdf,
    ).toEqual({ memoryMib: 512, passes: 4 });
    const parsed = parseEmbeddedVaultSettings({
      kdf: { memoryMib: 16, passes: 4 },
      settings: settings(),
    });
    expect(parsed?.kdf).toBeNull();
    expect(parsed?.settings.vault.order).toBe(4);
    expect(parseEmbeddedVaultSettings({ settings: settings() })?.kdf).toBeNull();
  });

  it("ignores a record without settings", () => {
    expect(parseEmbeddedVaultSettings({ ok: true })).toBeNull();
  });

  it("carries the overwriting settings, and reads a missing or unknown one as its default", () => {
    expect(parseEmbeddedVaultSettings({ settings: settings() })?.settings.security).toMatchObject({
      overwrite: "all",
      hide_sizes: false,
    });
    const carried = settings();
    const bare = {
      ...carried,
      security: { overwrite: "shred" },
    };
    expect(parseEmbeddedVaultSettings({ settings: bare })?.settings.security).toMatchObject({
      overwrite: "keys",
      hide_sizes: true,
    });
  });
});
