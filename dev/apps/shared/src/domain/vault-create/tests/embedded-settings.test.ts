import { describe, expect, it } from "vitest";
import { createEmptyCreateVaultDraft } from "../defaults";
import {
  applyEmbeddedVaultSettings,
  applyImportVaultName,
  parseEmbeddedVaultSettings,
  revertEmbeddedVaultSettings,
} from "../applyEmbeddedVaultSettings";
import {
  kdfChoiceFromCost,
  kdfCostFromChoice,
  type VaultSettingsConfig,
} from "../../vault-settings";

function settings(patch: Partial<VaultSettingsConfig> = {}): VaultSettingsConfig {
  return {
    vault: {
      id: "notes",
      display_name: "Notes",
      order: 4,
      password_hint: "pet",
      note: "tax year",
      hidden: true,
    },
    storage: { mode: "encrypted_dir", plain_files: "whole" },
    unlocked_folder: { encrypted: "on", confirm: true, devices: {} },
    backup: {
      enabled: false,
      mode: "keep_all",
      keep_last: 3,
      skip_unchanged: false,
      keep_current: false,
      devices: {},
    },
    security: {
      wipe_passes: 2,
      wipe_pattern: "zeros",
      overwrite: "all",
      hide_sizes: false,
    },
    auto_close: {
      enabled: true,
      idle_minutes: 5,
      when_busy: "close",
    },
    file_manager: { confirm_delete: false },
    seven_zip: {
      encrypt_file_names: false,
      archive_mode: "compress_encrypt",
      compression_level: 5,
      solid: true,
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
      note: "",
    };
    const snapshot = {
      ...draft,
      displayName: "Notes",
      note: "",
      passwordHint: "",
    };
    const next = applyEmbeddedVaultSettings(
      draft,
      { settings: settings(), kdf: { memoryMib: 2048, passes: 3 } },
      snapshot,
    );
    expect(next.displayName).toBe("Renamed");
    expect(next.note).toBe("tax year");
    expect(next.passwordHint).toBe("pet");
    expect(next.hidden).toBe(true);
    expect(next.backup.mode).toBe("keep_all");
    expect(next.backup.skip_unchanged).toBe(false);
    expect(next.backup.keep_current).toBe(false);
    expect(next.security.wipe_passes).toBe(2);
    expect(next.security.overwrite).toBe("all");
    expect(next.security.hide_sizes).toBe(false);
    expect(next.seven_zip.solid).toBe(true);
    expect(next.file_manager.confirm_delete).toBe(false);
    expect(kdfCostFromChoice(next.kdf)).toEqual({ memoryMib: 2048, passes: 3 });
    expect(next.kdf.memory.radio).toBeNull();
    expect(next.archiveKdf).toEqual({ memoryMib: 2048, passes: 3 });
    expect(next.groupMode).toBe("none");
    expect(next.storage.plain_files).toBe("whole");
  });

  it("keeps a backup mode the user already changed", () => {
    const snapshot = {
      ...createEmptyCreateVaultDraft([]),
      backup: {
        enabled: true,
        mode: "keep_all" as const,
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
      backup: { ...snapshot.backup, mode: "keep_last" as const },
    };
    const next = applyEmbeddedVaultSettings(
      draft,
      { settings: settings(), kdf: { memoryMib: 1024, passes: 8 } },
      snapshot,
    );
    expect(next.backup.mode).toBe("keep_last");
    expect(next.note).toBe("tax year");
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
      { settings: settings(), kdf: { memoryMib: 1024, passes: 8 } },
      snapshot,
    );
    expect(next.kdf).toEqual(typed);
  });

  it("brings every device's groups a file carried, and lets go of them with its settings", () => {
    const snapshot = createEmptyCreateVaultDraft([]);
    const devices = {
      ["b".repeat(32)]: {
        system: "windows" as const,
        selected: 1,
        next_number: 2,
        rows: [{ number: 1, name: "", path: "D:\\Backups" }],
      },
    };
    const applied = applyEmbeddedVaultSettings(
      snapshot,
      { settings: settings({ backup: { ...settings().backup, devices } }), kdf: null },
      snapshot,
    );
    expect(applied.backup.devices).toEqual(devices);
    expect(applied.unlocked_folder.encrypted).toBe("on");

    const reverted = revertEmbeddedVaultSettings(applied, applied, snapshot);
    expect(reverted.backup.devices).toEqual({});
  });

  it("does not change KDF for a store zip", () => {
    const draft = {
      ...createEmptyCreateVaultDraft([]),
      source: "import" as const,
      importKind: "backup" as const,
      importFileName: "20260528120000",
      importFilePath: "vaults/notes/backups/20260528120000",
      displayName: "Notes backup",
    };
    const next = applyEmbeddedVaultSettings(
      draft,
      { settings: settings(), kdf: { memoryMib: 2048, passes: 1 } },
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
    const next = applyEmbeddedVaultSettings(draft, { settings: settings(), kdf: null }, draft);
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
    expect(parsed?.settings.vault.note).toBe("tax year");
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
      security: { wipe_passes: 2, wipe_pattern: "zeros", overwrite: "shred" },
    };
    expect(parseEmbeddedVaultSettings({ settings: bare })?.settings.security).toMatchObject({
      overwrite: "keys",
      hide_sizes: true,
    });
  });
});
