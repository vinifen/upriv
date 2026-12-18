import { describe, expect, it } from "vitest";
import { createDraftFromBackup } from "../createDraftFromBackup";
import {
  createDraftForImportSource,
  createDraftForScratchSource,
  createDraftFromImportPackage,
} from "../createDraftFromImportPackage";
import {
  createVaultImportNeedsArchivePassword,
  createVaultImportPackage,
  createVaultSettingsLocked,
  importExtractApplies,
  importKeepBackupsApplies,
  importKeepSettingsApplies,
  importKeepWorkspaceApplies,
  importUsesCarriedSettings,
} from "../importKind";
import type { CreateVaultDraft, CreateVaultStepId } from "../types";
import {
  canSubmitCreateVault,
  getCreateVaultStepStatus,
  validateCreateVaultStep,
} from "../validate";
import { importZipClassificationFromProbe } from "../zipClassification";
import { createVaultDraftFixture, vaultSettingsFixture } from "./fixtures";

describe("createDraftFromBackup", () => {
  const backup = { key: "data/20260528120000-notes.zip", fileName: "20260528120000-notes.zip" };

  it("seeds import source with a backup-named display name", () => {
    const draft = createDraftFromBackup(backup, "notes", "Notes", [1]);
    expect(draft.source).toBe("import");
    expect(draft.importKind).toBe("backup");
    expect(draft.importFilePath).toBe("backup:notes/data/20260528120000-notes.zip");
    expect(draft.importFileName).toBe("20260528120000-notes.zip");
    expect(draft.displayName).toBe("Notes backup");
    expect(draft.order).toBe(2);
    expect(draft.groupMode).toBe("none");
  });

  it("suffixes the backup name when that name is taken", () => {
    const draft = createDraftFromBackup(backup, "notes", "Notes", [1], ["Notes backup"]);
    expect(draft.displayName).toBe("Notes backup 2");
  });

  it("points at the backup by its key and uses its backup name when named", () => {
    const draft = createDraftFromBackup(
      {
        key: "f1/saves/Trip.zip",
        fileName: "Trip.zip",
        name: "Trip",
      },
      "notes",
      "Notes",
      [1],
      ["Trip"],
    );
    expect(draft.importFileName).toBe("Trip.zip");
    expect(draft.importFilePath).toBe("backup:notes/f1/saves/Trip.zip");
    expect(draft.displayName).toBe("Trip 2");
  });

  it("pre-selects the source vault group", () => {
    const draft = createDraftFromBackup(backup, "notes", "Notes", [1], [], "work");
    expect(draft.groupMode).toBe("existing");
    expect(draft.groupId).toBe("work");
  });
});

describe("createDraftFromImportPackage", () => {
  it("leaves the vault name empty until the probe identifies a package", () => {
    const draft = createDraftFromImportPackage("Notes.zip", [3], {
      filePath: "/tmp/Notes.zip",
    });
    expect(draft.source).toBe("import");
    expect(draft.importKind).toBe("file");
    expect(draft.displayName).toBe("");
    expect(draft.importFilePath).toBe("/tmp/Notes.zip");
  });

  it("does not treat the filename as a filesystem path", () => {
    const draft = createDraftFromImportPackage("Notes.zip", []);
    expect(draft.importFileName).toBe("Notes.zip");
    expect(draft.importFilePath).toBe("");
    expect(draft.importShape).toBe("file");
  });

  it("keeps a dropped folder as a directory import", () => {
    const draft = createDraftFromImportPackage("Photos", [1], {
      filePath: "/tmp/Photos",
      shape: "directory",
    });
    expect(draft.importShape).toBe("directory");
    expect(draft.importFileName).toBe("Photos");
    expect(draft.importFilePath).toBe("/tmp/Photos");
    expect(draft.displayName).toBe("");
  });

  it("keeps a nonportable filename out of the vault name", () => {
    const draft = createDraftFromImportPackage("Notes: 2026.zip", []);
    expect(draft.displayName).toBe("");
  });
});

describe("createDraftFor*Source", () => {
  it("opens the wizard on import or scratch without a file", () => {
    expect(createDraftForImportSource([]).source).toBe("import");
    expect(createDraftForScratchSource([]).source).toBe("scratch");
  });
});

describe("createVaultImportPackage", () => {
  it("skips archive password for zip and backup copies", () => {
    expect(
      createVaultImportNeedsArchivePassword({
        source: "import",
        importKind: "backup",
        importFileName: "20260528120000-notes.zip",
      }),
    ).toBe(false);
    expect(
      createVaultImportNeedsArchivePassword({
        source: "import",
        importKind: "file",
        importFileName: "notes.zip",
      }),
    ).toBe(false);
    expect(
      createVaultImportNeedsArchivePassword({
        source: "import",
        importKind: "file",
        importFileName: "notes.7z",
      }),
    ).toBe(true);

    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "backup",
          importFileName: "20260528120000-notes.zip",
          importFilePath: "backup:notes/20260528120000-notes.zip",
          zipLayout: null,
        },
        "secret",
      ),
    ).toEqual({
      kind: "store_zip",
      archivePath: "backup:notes/20260528120000-notes.zip",
      archivePassword: undefined,
    });
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importFileName: "notes.7z",
          importFilePath: "/tmp/notes.7z",
          zipLayout: null,
        },
        "secret",
      ),
    ).toEqual({
      kind: "seven_zip",
      archivePath: "/tmp/notes.7z",
      archivePassword: "secret",
      keepWorkspace: false,
    });
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importFileName: "Notes.zip",
          importFilePath: "Notes.zip",
          zipLayout: "store",
        },
        "",
      ),
    ).toEqual({
      kind: "store_zip",
      archivePath: undefined,
      archivePassword: undefined,
    });
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importFileName: "Photos.zip",
          importFilePath: "/tmp/Photos.zip",
          zipLayout: "files",
        },
        "secret",
      ),
    ).toEqual({
      kind: "files_zip",
      archivePath: "/tmp/Photos.zip",
      archivePassword: undefined,
      keepWorkspace: false,
    });
    expect(
      createVaultImportNeedsArchivePassword({
        source: "import",
        importKind: "file",
        importFileName: "Photos.zip",
      }),
    ).toBe(false);
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importFileName: "Photos.zip",
          importFilePath: "/tmp/Photos.zip",
          zipLayout: "files",
          importExtract: false,
        },
        "secret",
      ),
    ).toEqual({
      kind: "os_tree",
      archivePath: "/tmp/Photos.zip",
      archivePassword: undefined,
    });
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importShape: "directory",
          importFileName: "Photos",
          importFilePath: "/tmp/Photos",
          zipLayout: null,
        },
        "secret",
      ),
    ).toEqual({
      kind: "os_tree",
      archivePath: "/tmp/Photos",
      archivePassword: undefined,
    });
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importShape: "directory",
          importFileName: "Photos",
          importFilePath: "content://tree/photos",
          zipLayout: null,
        },
        "secret",
      ),
    ).toEqual({
      kind: "os_tree",
      archivePath: "content://tree/photos",
      archivePassword: undefined,
    });
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importShape: "file",
          importFileName: "notes.pdf",
          importFilePath: "content://doc/notes.pdf",
          zipLayout: null,
        },
        "secret",
      ),
    ).toEqual({
      kind: "os_tree",
      archivePath: "content://doc/notes.pdf",
      archivePassword: undefined,
    });
    expect(
      createVaultImportNeedsArchivePassword({
        source: "import",
        importKind: "file",
        importFileName: "notes.7z",
        importExtract: false,
      }),
    ).toBe(false);
  });

  it("does not package a zip whose probe never returned a layout", () => {
    const draft = {
      source: "import" as const,
      importKind: "file" as const,
      importFileName: "Notes.zip",
      importFilePath: "/tmp/Notes.zip",
      importExtract: false,
      importZipProbeFailed: true,
    };
    expect(importExtractApplies(draft)).toBe(false);
    expect(() => createVaultImportPackage(draft, "secret")).toThrow(/not classified/);
  });
});

describe("importZipClassificationFromProbe", () => {
  const probed = (
    ok: boolean,
    kind: string,
    vaultName: string | null = null,
    settingsTooNew = false,
    backupCount = 0,
  ) => ({
    ok,
    kind,
    embedded: null,
    carriesWorkspace: false,
    vaultName,
    settingsTooNew,
    backupCount,
  });

  it("treats a files zip as documents and a store zip as a copy", () => {
    expect(importZipClassificationFromProbe(probed(true, "files_zip"))).toEqual({
      embedded: null,
      zipLayout: "files",
      carriesWorkspace: false,
      vaultName: null,
      settingsTooNew: false,
      backupCount: 0,
    });
    expect(importZipClassificationFromProbe(probed(true, "store_zip", "Notes"))).toEqual({
      embedded: null,
      zipLayout: "store",
      carriesWorkspace: false,
      vaultName: "Notes",
      settingsTooNew: false,
      backupCount: 0,
    });
    expect(importZipClassificationFromProbe(probed(false, "store_zip", "Notes"))).toEqual({
      embedded: null,
      zipLayout: "store",
      carriesWorkspace: false,
      vaultName: null,
      settingsTooNew: false,
      backupCount: 0,
    });
    expect(importZipClassificationFromProbe(probed(false, "files_zip"))).toBe(null);
  });

  it("says when the settings a zip carries are a newer Upriv's", () => {
    expect(
      importZipClassificationFromProbe(probed(true, "files_zip", "notes", true))?.settingsTooNew,
    ).toBe(true);
    expect(
      importZipClassificationFromProbe(probed(true, "store_zip", "notes", true))?.settingsTooNew,
    ).toBe(true);
  });

  it("counts the backups only a store copy carries", () => {
    expect(
      importZipClassificationFromProbe(probed(true, "store_zip", "Notes", false, 3))?.backupCount,
    ).toBe(3);
    expect(
      importZipClassificationFromProbe(probed(false, "store_zip", null, false, 3))?.backupCount,
    ).toBe(0);
    expect(
      importZipClassificationFromProbe(probed(true, "files_zip", null, false, 3))?.backupCount,
    ).toBe(0);
  });

  it("keeps what a plain-text zip carries and the name of its vault folder", () => {
    const embedded = { settings: vaultSettingsFixture(), kdf: null, folderLists: null };
    expect(
      importZipClassificationFromProbe({
        ok: true,
        kind: "files_zip",
        embedded,
        carriesWorkspace: true,
        vaultName: "test",
        settingsTooNew: false,
        backupCount: 0,
      }),
    ).toEqual({
      embedded,
      zipLayout: "files",
      carriesWorkspace: true,
      vaultName: "test",
      settingsTooNew: false,
      backupCount: 0,
    });
  });
});

describe("the .upriv-meta switches", () => {
  const sevenZip = createVaultDraftFixture([], {
    source: "import",
    importFileName: "Notes.7z",
    importFilePath: "/tmp/Notes.7z",
  });
  const plainZip = createVaultDraftFixture([], {
    source: "import",
    importFileName: "Notes plain text.zip",
    importFilePath: "/tmp/Notes plain text.zip",
    zipLayout: "files",
    importCarriesWorkspace: true,
    importCarriesSettings: true,
  });

  it("shows both on a .7z, which cannot be read before its password", () => {
    expect(importKeepWorkspaceApplies(sevenZip)).toBe(true);
    expect(importKeepSettingsApplies(sevenZip)).toBe(true);
    expect(importKeepWorkspaceApplies({ ...sevenZip, importExtract: false })).toBe(false);
    expect(importKeepSettingsApplies({ ...sevenZip, importExtract: false })).toBe(false);
  });

  it("shows each one on a .zip only when the file carries it", () => {
    expect(importKeepWorkspaceApplies(plainZip)).toBe(true);
    expect(importKeepSettingsApplies(plainZip)).toBe(true);
    const ordinary = { ...plainZip, importCarriesWorkspace: false, importCarriesSettings: false };
    expect(importKeepWorkspaceApplies(ordinary)).toBe(false);
    expect(importKeepSettingsApplies(ordinary)).toBe(false);
  });

  it("does not show on an encrypted vault zip", () => {
    const store = { ...plainZip, zipLayout: "store" as const };
    expect(importKeepWorkspaceApplies(store)).toBe(false);
    expect(importKeepSettingsApplies(store)).toBe(false);
  });

  it("sends the layout choice with a .7z and a .zip of files only", () => {
    expect(createVaultImportPackage(sevenZip, "secret")?.keepWorkspace).toBe(true);
    expect(createVaultImportPackage(plainZip, "secret")?.keepWorkspace).toBe(true);
    expect(
      createVaultImportPackage({ ...plainZip, importKeepWorkspace: false }, "secret")
        ?.keepWorkspace,
    ).toBe(false);
    expect(
      createVaultImportPackage({ ...plainZip, zipLayout: "store" }, "secret")?.keepWorkspace,
    ).toBeUndefined();
  });

  it("offers the carried backups only on a store copy that carries some", () => {
    const store = { ...plainZip, zipLayout: "store" as const, importBackupCount: 2 };
    expect(importKeepBackupsApplies(store)).toBe(true);
    expect(importKeepBackupsApplies({ ...store, importBackupCount: 0 })).toBe(false);
    expect(importKeepBackupsApplies({ ...plainZip, importBackupCount: 2 })).toBe(false);
    expect(importKeepBackupsApplies({ ...sevenZip, importBackupCount: 2 })).toBe(false);
    expect(importKeepBackupsApplies({ ...store, importKind: "backup" })).toBe(false);
  });

  it("sends the backups choice only with a store copy that carries some, on by default", () => {
    const store = { ...plainZip, zipLayout: "store" as const, importBackupCount: 2 };
    expect(createVaultImportPackage(store, undefined)?.keepBackups).toBe(true);
    expect(
      createVaultImportPackage({ ...store, importKeepBackups: false }, undefined)?.keepBackups,
    ).toBe(false);
    expect(
      createVaultImportPackage({ ...store, importBackupCount: 0 }, undefined)?.keepBackups,
    ).toBeUndefined();
    expect(createVaultImportPackage(plainZip, "secret")?.keepBackups).toBeUndefined();
  });

  it("keeps a store copy on its settings with no switch to turn off", () => {
    expect(importUsesCarriedSettings({ ...plainZip, zipLayout: "store" })).toBe(true);
    expect(
      importUsesCarriedSettings({
        source: "import",
        importKind: "backup",
        importKeepSettings: false,
      }),
    ).toBe(true);
    expect(importUsesCarriedSettings({ ...plainZip, importKeepSettings: false })).toBe(false);
    expect(importUsesCarriedSettings({ ...plainZip, importExtract: false })).toBe(false);
  });
});

describe("createVaultSettingsLocked", () => {
  const sevenZip = createVaultDraftFixture([], {
    source: "import",
    importFileName: "Notes.7z",
    importFilePath: "/tmp/Notes.7z",
    displayName: "",
  });

  it("locks a .7z until its password test passes", () => {
    expect(createVaultSettingsLocked(sevenZip)).toBe(true);
    expect(createVaultSettingsLocked({ ...sevenZip, archivePasswordValidated: true })).toBe(false);
  });

  it("does not lock when the file's settings are turned off, or it is stored whole", () => {
    expect(createVaultSettingsLocked({ ...sevenZip, importKeepSettings: false })).toBe(false);
    expect(createVaultSettingsLocked({ ...sevenZip, importExtract: false })).toBe(false);
  });

  it("does not lock any other import", () => {
    expect(
      createVaultSettingsLocked(
        createVaultDraftFixture([], {
          source: "import",
          importFileName: "Notes.zip",
          importFilePath: "/tmp/Notes.zip",
          zipLayout: "files",
        }),
      ),
    ).toBe(false);
    expect(createVaultSettingsLocked(createVaultDraftFixture())).toBe(false);
  });

  it("lets the person walk past the locked name, then asks for it once it can be typed", () => {
    expect(validateCreateVaultStep("identity", sevenZip, [])).toEqual([]);
    expect(
      validateCreateVaultStep("identity", { ...sevenZip, archivePasswordValidated: true }, []),
    ).toEqual(["empty"]);
    expect(canSubmitCreateVault(sevenZip, [])).toBe(false);
  });

  it("shows the locked steps as waiting, not ready, until the test passes", () => {
    const status = (step: CreateVaultStepId, draft: CreateVaultDraft) =>
      getCreateVaultStepStatus(step, draft, [], new Set(), false);
    expect(status("identity", sevenZip)).toBe("waiting");
    expect(status("general", sevenZip)).toBe("waiting");
    expect(status("advanced", sevenZip)).toBe("waiting");
    expect(status("password", sevenZip)).toBe("incomplete");
    expect(status("general", { ...sevenZip, archivePasswordValidated: true })).toBe("ready");
  });
});
