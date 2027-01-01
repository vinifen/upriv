import { describe, expect, it } from "vitest";
import {
  canSubmitCreateVault,
  isLifecyclePasswordPresent,
  isMockLifecyclePasswordValid,
  validateCreateVaultStep,
  validateAllCreateVaultSteps,
  type CreateVaultDraft,
  type CreateVaultLists,
} from "..";
import type { AppUnlockedFolders, DeviceGroups, HereDevice } from "../../folder-lists";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../../vault/constants";
import type { TakenVaultName } from "../../vault/vaultName";
import { createVaultDraftFixture } from "./fixtures";

const HERE = "a".repeat(32);
const DESK: HereDevice = { id: HERE, system: "linux" };
const APP_UNLOCKED_OFF: AppUnlockedFolders = { when_encrypted: false, devices: {} };

/** The lists a new vault joins on `here`, with the app's unlocked folders as given. */
function lists(
  appUnlocked: AppUnlockedFolders = APP_UNLOCKED_OFF,
  here: HereDevice = DESK,
): CreateVaultLists {
  return { here, appUnlocked, dataFolder: "/data/Upriv" };
}

/** This device's group with one row at `path`, first in its order. */
function rowsHere<F extends string>(path: string): DeviceGroups<F> {
  return {
    [HERE]: {
      system: "linux",
      order: [1],
      next_number: 2,
      rows: [{ number: 1, name: "", path }],
    },
  };
}

describe("validateCreateVaultStep", () => {
  it("requires source on source step", () => {
    expect(
      validateCreateVaultStep("source", createVaultDraftFixture([], { source: null }), []),
    ).toEqual(["source_missing"]);
  });

  it("waits until core has looked into a .zip or a folder, then accepts a vault or files", () => {
    const zip = { importFileName: "Photos.zip", importFilePath: "/tmp/Photos.zip" };
    const folder = {
      importShape: "directory" as const,
      importFileName: "Photos",
      importFilePath: "/tmp/Photos",
    };
    for (const chosen of [zip, folder]) {
      const problems = (found: Partial<CreateVaultDraft> = {}) =>
        validateCreateVaultStep(
          "source",
          createVaultDraftFixture([], { source: "import", ...chosen, ...found }),
          [],
        );
      expect(problems()).toEqual(["import_pending"]);
      expect(problems({ importLayout: "files" })).toEqual([]);
      expect(problems({ importLayout: "store" })).toEqual([]);
      expect(problems({ importProbeFailed: true })).toEqual(["import_unreadable"]);
      expect(problems({ importProbeFailed: true, importTooNew: true })).toEqual([
        "import_file_too_new",
      ]);
    }
  });

  it("says at the Source step when a backup could not be looked into", () => {
    const backup = createVaultDraftFixture([], {
      source: "import",
      importKind: "backup",
      importFileName: "20260528120000-notes.zip",
      importFilePath: "backup:notes/20260528120000-notes.zip",
      importProbeFailed: true,
    });
    expect(validateCreateVaultStep("source", backup, [])).toEqual(["import_unreadable"]);
    expect(validateCreateVaultStep("source", { ...backup, importTooNew: true }, [])).toEqual([
      "import_file_too_new",
    ]);
  });

  it("accepts a normal file, and a .zip that does not open only while it stays one file", () => {
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], {
          source: "import",
          importFileName: "notes.txt",
          importFilePath: "/tmp/notes.txt",
        }),
        [],
      ),
    ).toEqual([]);
    const rejected = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Photos.zip",
      importFilePath: "/tmp/Photos.zip",
      importRejected: true,
    });
    expect(validateCreateVaultStep("source", rejected, [])).toEqual(["import_rejected"]);
    expect(validateCreateVaultStep("source", { ...rejected, importExtract: false }, [])).toEqual(
      [],
    );
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          source: "import",
          importFileName: "notes.txt",
          importFilePath: "/tmp/notes.txt",
          password: "",
          passwordConfirm: "",
        }),
        [],
      ),
    ).toContain("password_empty");
  });

  it("requires an import file on the source step", () => {
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], { source: "import", importFileName: "" }),
        [],
      ),
    ).toContain("import_file_missing");
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], { source: "import", importFileName: "backup.zip" }),
        [],
      ),
    ).toContain("import_file_missing");
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], {
          source: "import",
          importFileName: "backup.zip",
          importFilePath: "/tmp/backup.zip",
          importLayout: "store",
        }),
        [],
      ),
    ).not.toContain("import_file_missing");
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], {
          source: "import",
          importFileName: "backup.zip",
          importFilePath: "content://com.android.externalstorage/document/zip",
        }),
        [],
      ),
    ).toContain("import_file_missing");
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], {
          source: "import",
          importShape: "directory",
          importFileName: "Photos",
          importFilePath: "content://com.android.externalstorage.documents/tree/primary",
        }),
        [],
      ),
    ).not.toContain("import_file_missing");
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], {
          source: "import",
          importKind: "backup",
          importFileName: "20260528120000-notes.zip",
          importFilePath: "backup:notes/20260528120000-notes.zip",
        }),
        [],
      ),
    ).not.toContain("import_file_missing");
  });

  it("allows backup import while other vaults stay open", () => {
    expect(
      validateCreateVaultStep(
        "source",
        createVaultDraftFixture([], {
          source: "import",
          importKind: "backup",
          importFileName: "20260528120000-notes.zip",
          importFilePath: "backup:notes/20260528120000-notes.zip",
        }),
        [],
      ),
    ).toEqual([]);
  });

  it("rejects the name of another vault, and one that makes its folder", () => {
    const taken: TakenVaultName[] = [{ id: "my-vault", reason: "vault", vault: "My Vault" }];
    const check = (displayName: string) =>
      validateCreateVaultStep("name", createVaultDraftFixture([], { displayName }), taken);
    expect(check("My Vault")).toEqual(["taken"]);
    expect(check("my  VAULT")).toEqual(["taken"]);
    expect(check("My-Vault")).toEqual(["taken"]);
    expect(check("My Vault 2")).toEqual([]);
  });

  it("rejects a name Upriv keeps for its own folders", () => {
    const draft = createVaultDraftFixture([], { displayName: "Upriv backups" });
    expect(validateCreateVaultStep("name", draft, [])).toEqual(["reserved_by_upriv"]);
  });

  it("rejects a name over the limit", () => {
    const name = "a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH);
    expect(
      validateCreateVaultStep("name", createVaultDraftFixture([], { displayName: name }), []),
    ).toEqual([]);
    expect(
      validateCreateVaultStep("name", createVaultDraftFixture([], { displayName: `${name}b` }), []),
    ).toContain("too_long");
  });

  it("requires password match on scratch password step", () => {
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { passwordConfirm: "other" }),
        [],
      ),
    ).toContain("password_mismatch");
  });

  it("allows short and reserved mock passwords on live create", () => {
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { password: "abc", passwordConfirm: "abc" }),
        [],
      ),
    ).toEqual([]);
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { password: "wrong", passwordConfirm: "wrong" }),
        [],
      ),
    ).toEqual([]);
  });

  it("measures create-vault empty-detect with trim only", () => {
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { password: "  ab", passwordConfirm: "  ab" }),
        [],
      ),
    ).toEqual([]);
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { password: "   ", passwordConfirm: "   " }),
        [],
      ),
    ).toEqual([]);
  });

  it("requires the .7z's password, tested, on the password step", () => {
    const sevenZip = { source: "import", importFileName: "backup.7z" } as const;
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { ...sevenZip, archivePassword: "", password: "" }),
        [],
      ),
    ).toEqual(["archive_password_empty", "archive_password_untested"]);
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          ...sevenZip,
          archivePassword: "file-pass",
          archivePasswordTestFailed: true,
        }),
        [],
      ),
    ).toEqual(["archive_password_wrong"]);
  });

  it("asks only for the vault's own password when the .7z has none", () => {
    const open = createVaultDraftFixture([], {
      source: "import",
      importFileName: "backup.7z",
      importFilePath: "/tmp/backup.7z",
      archivePassword: "",
      archivePasswordValidated: true,
      password: "",
      passwordConfirm: "",
    });
    expect(validateCreateVaultStep("password", open, [])).toEqual(["password_empty"]);
    const typed = { ...open, password: "vault-pass", passwordConfirm: "vault-pass" };
    expect(validateCreateVaultStep("password", typed, [])).toEqual([]);
    expect(canSubmitCreateVault(typed, [])).toBe(true);
  });

  /** The vault opens with the .7z's password, or with one of its own, typed twice. */
  it("asks a vault made from a .7z for a password of its own only when it takes one", () => {
    const tested = {
      source: "import",
      importFileName: "backup.7z",
      archivePassword: "file-pass",
      archivePasswordValidated: true,
      password: "",
      passwordConfirm: "",
    } as const;
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { ...tested, vaultPasswordChoice: "archive" }),
        [],
      ),
    ).toEqual([]);
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], { ...tested, vaultPasswordChoice: "own" }),
        [],
      ),
    ).toEqual(["password_empty"]);
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          ...tested,
          vaultPasswordChoice: "own",
          password: "vault-pass",
          passwordConfirm: "vault-pas",
        }),
        [],
      ),
    ).toEqual(["password_mismatch"]);
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          ...tested,
          vaultPasswordChoice: "own",
          password: "vault-pass",
          passwordConfirm: "vault-pass",
        }),
        [],
      ),
    ).toEqual([]);
  });

  it("skips archive password for a store zip and a backup, and requires one for documents", () => {
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          source: "import",
          importKind: "file",
          importFileName: "notes.zip",
          importLayout: "store",
          password: "",
          archivePasswordValidated: false,
        }),
        [],
      ),
    ).toEqual([]);
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          source: "import",
          importKind: "file",
          importFileName: "Photos.zip",
          importLayout: "files",
          password: "",
          passwordConfirm: "",
        }),
        [],
      ),
    ).toContain("password_empty");
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          source: "import",
          importKind: "backup",
          importFileName: "20260528120000-notes.zip",
          importFilePath: "backup:notes/20260528120000-notes.zip",
          password: "",
          archivePasswordValidated: false,
        }),
        [],
      ),
    ).toEqual([]);
  });

  it("tells a test that could not tell apart from a wrong archive password", () => {
    expect(
      validateCreateVaultStep(
        "password",
        createVaultDraftFixture([], {
          source: "import",
          importFileName: "notes.7z",
          archivePassword: "secret",
          archivePasswordValidated: false,
          archivePasswordTestError: { key: "error.insufficient_ram_import" },
        }),
        [],
      ),
    ).toEqual(["archive_password_test_error"]);
  });

  it("requires a group id when assigning to an existing group", () => {
    expect(
      validateCreateVaultStep(
        "settings",
        createVaultDraftFixture([], { groupMode: "existing", groupId: "" }),
        [],
      ),
    ).toContain("group_missing");
  });

  it("rejects a stale existing group id", () => {
    expect(
      validateCreateVaultStep(
        "settings",
        createVaultDraftFixture([], { groupMode: "existing", groupId: "gone" }),
        [],
        ["work"],
      ),
    ).toContain("group_missing");
  });

  it("requires a group name when creating a group on finalize", () => {
    expect(
      validateCreateVaultStep(
        "settings",
        createVaultDraftFixture([], { groupMode: "create", groupName: "" }),
        [],
      ),
    ).toContain("group_name_empty");
  });

  it("refuses a backup row of any device whose path cannot be used", () => {
    const withFolder = (path: string) => {
      const draft = createVaultDraftFixture();
      return {
        ...draft,
        backup: { ...draft.backup, devices: rowsHere<"inherit" | "default">(path) },
      };
    };
    const refused = [
      "",
      "usb",
      "/data/.upriv/x",
      "/mnt/upriv-unlocked/x",
      "/mnt/upriv-backups/notes",
      // Default folder already names these.
      "/data/Upriv",
      "/data/Upriv/upriv-backups",
    ];
    for (const path of refused) {
      expect(
        validateCreateVaultStep("settings", withFolder(path), [], [], lists()),
        path,
      ).toContain("backup_folder_row_invalid");
    }
    expect(validateCreateVaultStep("settings", withFolder("/mnt/usb"), [], [], lists())).toEqual(
      [],
    );
    // Core writes a new vault's lists as they are: another device's rows are
    // checked too, against that device's system.
    const laptop = lists(APP_UNLOCKED_OFF, { ...DESK, id: "b".repeat(32) });
    expect(validateCreateVaultStep("settings", withFolder("/data/Upriv"), [], [], laptop)).toEqual(
      [],
    );
    expect(validateCreateVaultStep("settings", withFolder("usb"), [], [], laptop)).toEqual([
      "backup_folder_row_invalid",
    ]);
    expect(validateCreateVaultStep("settings", withFolder("/mnt/usb"), [], [], laptop)).toEqual([]);
  });

  it("has nothing to check while backups follow the app default", () => {
    const draft = createVaultDraftFixture();
    expect(validateCreateVaultStep("settings", draft, [])).toEqual([]);
  });
});

describe("canSubmitCreateVault", () => {
  it("returns true for a complete scratch draft", () => {
    expect(canSubmitCreateVault(createVaultDraftFixture(), [])).toBe(true);
  });

  it("returns false when any step has errors", () => {
    const errors = validateAllCreateVaultSteps(
      createVaultDraftFixture([], { displayName: "" }),
      [],
    );
    expect(Object.keys(errors).length).toBeGreaterThan(0);
    expect(canSubmitCreateVault(createVaultDraftFixture([], { displayName: "" }), [])).toBe(false);
  });

  it("refuses an unlocked folder row of this device whose path cannot be used", () => {
    const withFolder = (path: string) =>
      createVaultDraftFixture([], {
        unlocked_folder: {
          when_encrypted: "inherit",
          confirm_changes: true,
          devices: rowsHere<"inherit">(path),
        },
      });
    expect(validateCreateVaultStep("settings", withFolder("relative"), [], [], lists())).toEqual([
      "unlocked_folder_row_invalid",
    ]);
    expect(canSubmitCreateVault(withFolder("relative"), [], [], lists())).toBe(false);
    expect(validateCreateVaultStep("settings", withFolder("/mnt/ssd"), [], [], lists())).toEqual(
      [],
    );
  });

  it("accepts a vault that uses the app's unlocked folder", () => {
    const draft = createVaultDraftFixture();
    expect(validateCreateVaultStep("settings", draft, [], [], lists())).toEqual([]);
    expect(canSubmitCreateVault(draft, [], [], lists())).toBe(true);
  });

  it("waits for a folder when the draft turns the vault's folder on and none is chosen here", () => {
    const on = createVaultDraftFixture([], {
      unlocked_folder: { when_encrypted: "on", confirm_changes: true, devices: {} },
    });
    expect(validateCreateVaultStep("settings", on, [], [], lists())).toEqual([
      "unlocked_folder_unchosen",
    ]);
    expect(canSubmitCreateVault(on, [], [], lists())).toBe(false);

    // A row of its own, or a folder of the app's list here, gives it one.
    const withRow = createVaultDraftFixture([], {
      unlocked_folder: {
        when_encrypted: "on",
        confirm_changes: true,
        devices: rowsHere<"inherit">("/mnt/ssd"),
      },
    });
    expect(validateCreateVaultStep("settings", withRow, [], [], lists())).toEqual([]);
    const beside: AppUnlockedFolders = {
      when_encrypted: false,
      devices: {
        [HERE]: { system: "linux", order: ["beside_data_folder"], next_number: 1, rows: [] },
      },
    };
    expect(validateCreateVaultStep("settings", on, [], [], lists(beside))).toEqual([]);

    // A phone mounts no encrypted vault's folder; a plain-text vault asks where at its open.
    const phone = lists(APP_UNLOCKED_OFF, { ...DESK, system: "android" });
    expect(validateCreateVaultStep("settings", on, [], [], phone)).toEqual([]);
    const plain = {
      ...on,
      storage: { mode: "plain_text" as const, plain_files: "chosen" as const },
    };
    expect(validateCreateVaultStep("settings", plain, [], [], lists())).toEqual([]);
  });

  it("leaves a vault that follows the app's switch to the app's own settings", () => {
    const appOn: AppUnlockedFolders = { when_encrypted: true, devices: {} };
    const draft = createVaultDraftFixture();
    expect(validateCreateVaultStep("settings", draft, [], [], lists(appOn))).toEqual([]);
  });

  it("allows plain_text on the settings step", () => {
    const draft = createVaultDraftFixture([], {
      storage: { mode: "plain_text", plain_files: "chosen" },
    });
    expect(validateCreateVaultStep("settings", draft, [])).toEqual([]);
    expect(canSubmitCreateVault(draft, [])).toBe(true);
  });
});

describe("isMockLifecyclePasswordValid", () => {
  it.each([
    ["pass", true],
    ["  abcd  ", true],
    ["  ab", false],
    ["abc", false],
    ["", false],
    ["   ", false],
    ["wrong", false],
    ["  wrong  ", false],
  ])("%j → %s", (password, expected) => {
    expect(isMockLifecyclePasswordValid(password)).toBe(expected);
  });
});

describe("isLifecyclePasswordPresent", () => {
  it.each([
    ["pass", true],
    ["  abcd  ", true],
    ["  ab", true],
    ["wrong", true],
    ["   ", true],
    ["", false],
  ])("%j → %s", (password, expected) => {
    expect(isLifecyclePasswordPresent(password)).toBe(expected);
  });
});
