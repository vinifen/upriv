import { describe, expect, it } from "vitest";
import { buildCreateVaultResult } from "..";
import { kdfChoiceFromCost } from "../../vault-settings";
import { createVaultDraftFixture } from "./fixtures";

describe("buildCreateVaultResult", () => {
  it("builds normalized settings and vault id from draft", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([1, 2], {
        displayName: "My Vault",
        storage: { mode: "plain_text", plain_files: "chosen" },
        security: {
          overwrite: "keys",
          hide_sizes: true,
        },
      }),
    );

    expect(result.vaultId).toBe("my-vault");
    expect(result.storageMode).toBe("plain_text");
    expect(result.settings.storage.mode).toBe("plain_text");
    expect(result.settings.vault.display_name).toBe("My Vault");
    expect(result.kdf).toEqual({ memoryMib: 256, passes: 8 });
    expect(result.settings.vault.order).toBe(3);
    expect(result.groupAssignment).toEqual({ kind: "none" });
    expect(result.source).toBe("scratch");
  });

  it("carries the unlock effort for a `.7z` import (new store/ is wrapped here)", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        source: "import",
        importFileName: "backup.7z",
        kdf: kdfChoiceFromCost({ memoryMib: 1024, passes: 4 }),
      }),
      [],
    );
    expect(result.kdf).toEqual({ memoryMib: 1024, passes: 4 });
  });

  it("saves what the other inputs read, held to the limits", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        kdf: {
          memory: { radio: null, text: "1,5", last: 512, unit: "auto" },
          passes: { radio: null, text: "100", last: 12 },
        },
      }),
      [],
    );
    expect(result.kdf).toEqual({ memoryMib: 1536, passes: 64 });
  });

  it("writes no unlock effort for an Upriv `.zip` (vault.header owns the cost)", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        source: "import",
        importFileName: "notes.zip",
        importLayout: "store",
        kdf: kdfChoiceFromCost({ memoryMib: 64, passes: 8 }),
      }),
      [],
    );
    expect(result.kdf).toBeUndefined();
  });

  it("carries the unlock effort when the .zip is ordinary files", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        source: "import",
        importFileName: "Photos.zip",
        importLayout: "files",
        kdf: kdfChoiceFromCost({ memoryMib: 128, passes: 8 }),
      }),
      [],
    );
    expect(result.kdf).toEqual({ memoryMib: 128, passes: 8 });
  });

  it("writes no unlock effort for create-from-backup (copy store/; do not rewrite KDF)", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        source: "import",
        importKind: "backup",
        importFileName: "20260528120000-notes.zip",
        importFilePath: "backup:notes/20260528120000-notes.zip",
        kdf: kdfChoiceFromCost({ memoryMib: 64, passes: 8 }),
      }),
      [],
    );
    expect(result.kdf).toBeUndefined();
  });

  it("still chooses an effort when the file only lives under a folder named backups", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        source: "import",
        importFileName: "Photos.7z",
        importFilePath: "backup:notes/Photos.7z",
        kdf: kdfChoiceFromCost({ memoryMib: 64, passes: 8 }),
      }),
      [],
    );
    expect(result.kdf).toEqual({ memoryMib: 64, passes: 8 });
  });

  it("sends the folder names a new vault's rows hold, without the draft's mark", () => {
    const device = "a".repeat(32);
    const row = { number: 1, name: "Black SSD", path: "/mnt/ssd" };
    const list = { system: "linux" as const, next_number: 2, order: [1, "inherit" as const] };
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        unlocked_folder: {
          when_encrypted: "inherit",
          confirm_changes: true,
          devices: { [device]: { ...list, rows: [{ ...row, renamed: true }] } },
        },
      }),
      [],
    );
    expect(result.settings.unlocked_folder.devices[device].rows).toEqual([row]);
  });

  it("carries deferred existing-group assignment", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        groupMode: "existing",
        groupId: "work",
      }),
      [],
    );
    expect(result.groupAssignment).toEqual({ kind: "existing", groupId: "work" });
  });

  it("carries deferred create-group assignment", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        groupMode: "create",
        groupName: "  Travel  ",
      }),
      [],
    );
    expect(result.groupAssignment).toEqual({ kind: "create", displayName: "Travel" });
  });

  it("collapses extra spaces in vault and group names", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        displayName: "My    Vault",
        groupMode: "create",
        groupName: "Work    Notes",
      }),
      [],
    );
    expect(result.displayName).toBe("My Vault");
    expect(result.settings.vault.display_name).toBe("My Vault");
    expect(result.groupAssignment).toEqual({ kind: "create", displayName: "Work Notes" });
  });

  it("keeps the overwriting and seven_zip values from the draft", () => {
    const result = buildCreateVaultResult(
      createVaultDraftFixture([], {
        security: {
          overwrite: "all",
          hide_sizes: false,
        },
        seven_zip: {
          encrypt_file_names: false,
          compression: "high",
        },
      }),
      [],
    );
    expect(result.settings.security.overwrite).toBe("all");
    expect(result.settings.security.hide_sizes).toBe(false);
    expect(result.settings.seven_zip.compression).toBe("high");
    expect(result.settings.seven_zip.encrypt_file_names).toBe(false);
  });
});
