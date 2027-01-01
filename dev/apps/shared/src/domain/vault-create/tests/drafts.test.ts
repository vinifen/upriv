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
  createVaultMakesNewStore,
  createVaultSettingsLocked,
  importCopiesFolder,
  importExtractApplies,
  importIsLookedInto,
  importKeepBackupsApplies,
  importKeepSettingsApplies,
  importKeepWorkspaceApplies,
  importPending,
  importSevenZipHasNoPassword,
  importsVaultCopy,
  importUsesCarriedSettings,
  importVaultOnlyApplies,
} from "../importKind";
import type { CreateVaultDraft, CreateVaultStepId } from "../types";
import {
  canSubmitCreateVault,
  getCreateVaultStepStatus,
  validateCreateVaultStep,
} from "../validate";
import { createVaultDraftFixture } from "./fixtures";

describe("createDraftFromBackup", () => {
  const backup = {
    key: "data/rotating/20260528120000-notes.zip",
    fileName: "20260528120000-notes.zip",
  };

  it("seeds import source with a backup-named display name", () => {
    const draft = createDraftFromBackup(backup, "notes", "Notes", [1]);
    expect(draft.source).toBe("import");
    expect(draft.importKind).toBe("backup");
    expect(draft.importFilePath).toBe("backup:notes/data/rotating/20260528120000-notes.zip");
    expect(draft.importFileName).toBe("20260528120000-notes.zip");
    expect(draft.displayName).toBe("Notes backup");
    expect(draft.order).toBe(2);
    expect(draft.groupMode).toBe("none");
  });

  it("suffixes the backup name when that name is taken", () => {
    const draft = createDraftFromBackup(
      backup,
      "notes",
      "Notes",
      [1],
      [{ id: "notes-backup", reason: "vault", vault: "Notes backup" }],
    );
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
      [{ id: "trip", reason: "backups_folder" }],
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
          importLayout: null,
        },
        "secret",
      ),
    ).toEqual({
      kind: "store",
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
          importLayout: null,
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
          importLayout: "store",
        },
        "",
      ),
    ).toEqual({
      kind: "store",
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
          importLayout: "files",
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
          importLayout: "files",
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
          importLayout: "files",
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
          importLayout: "files",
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
          importLayout: null,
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

  it("sends a vault folder with the name its picker gave, which a phone's address does not hold", () => {
    expect(
      createVaultImportPackage(
        {
          source: "import",
          importKind: "file",
          importShape: "directory",
          importFileName: "notes",
          importFilePath: "content://tree/notes",
          importLayout: "store",
        },
        undefined,
      ),
    ).toEqual({ kind: "store", archivePath: "content://tree/notes", name: "notes" });
  });

  it("opens a .7z that has no password with none", () => {
    const open = {
      source: "import" as const,
      importFileName: "notes.7z",
      importFilePath: "/tmp/notes.7z",
      archivePassword: "",
      archivePasswordValidated: true,
    };
    expect(importSevenZipHasNoPassword(open)).toBe(true);
    expect(createVaultImportNeedsArchivePassword(open)).toBe(false);
    expect(createVaultImportPackage(open, undefined)).toEqual({
      kind: "seven_zip",
      archivePath: "/tmp/notes.7z",
      keepWorkspace: false,
    });
    expect(importSevenZipHasNoPassword({ ...open, archivePasswordValidated: false })).toBe(false);
    expect(importSevenZipHasNoPassword({ ...open, importExtract: false })).toBe(false);
  });
});

describe("what a chosen file or folder will be", () => {
  const zip = createVaultDraftFixture([], {
    source: "import",
    importFileName: "Notes.zip",
    importFilePath: "/tmp/Notes.zip",
  });
  const folder = createVaultDraftFixture([], {
    source: "import",
    importShape: "directory",
    importFileName: "Notes",
    importFilePath: "/tmp/Notes",
  });
  const backup = createVaultDraftFixture([], {
    source: "import",
    importKind: "backup",
    importFileName: "20260528120000-notes.zip",
    importFilePath: "backup:notes/20260528120000-notes.zip",
  });
  const sevenZip = createVaultDraftFixture([], {
    source: "import",
    importFileName: "Notes.7z",
    importFilePath: "/tmp/Notes.7z",
  });
  const document = createVaultDraftFixture([], {
    source: "import",
    importFileName: "notes.pdf",
    importFilePath: "/tmp/notes.pdf",
  });

  it("has core look into a .zip, a folder, and a backup as soon as they are chosen", () => {
    expect([zip, folder, backup].map(importIsLookedInto)).toEqual([true, true, true]);
    expect([sevenZip, document].map(importIsLookedInto)).toEqual([false, false]);
    expect(importIsLookedInto({ ...zip, source: "scratch" })).toBe(false);
  });

  it("waits until core answers or cannot, and never for a backup, which is a vault", () => {
    expect([zip, folder].map(importPending)).toEqual([true, true]);
    expect(importPending(backup)).toBe(false);
    expect(importPending({ ...folder, importLayout: "files" })).toBe(false);
    expect(importPending({ ...zip, importRejected: true })).toBe(false);
    expect(importPending({ ...zip, importProbeFailed: true })).toBe(false);
  });

  it("copies the vault a .zip or a folder holds, unless its switch is off", () => {
    for (const chosen of [zip, folder]) {
      const vault = { ...chosen, importLayout: "store" as const, importOtherItems: 2 };
      expect(importsVaultCopy(vault)).toBe(true);
      expect(importVaultOnlyApplies(vault)).toBe(true);
      expect(importsVaultCopy({ ...vault, importVaultOnly: false })).toBe(false);
      expect(importVaultOnlyApplies({ ...vault, importVaultOnly: false })).toBe(true);
      expect(importVaultOnlyApplies({ ...vault, importOtherItems: 0 })).toBe(false);
      expect(importsVaultCopy({ ...chosen, importLayout: "files" })).toBe(false);
    }
    expect(importsVaultCopy(backup)).toBe(true);
    expect(importVaultOnlyApplies({ ...backup, importOtherItems: 2 })).toBe(false);
  });

  it("offers Extract on a .7z, and on a .zip that goes in as files or that core cannot open", () => {
    expect(importExtractApplies(sevenZip)).toBe(true);
    expect(importExtractApplies(zip)).toBe(false);
    expect(importExtractApplies({ ...zip, importLayout: "files" })).toBe(true);
    expect(importExtractApplies({ ...zip, importRejected: true })).toBe(true);
    expect(importExtractApplies({ ...zip, importProbeFailed: true })).toBe(false);
    expect(importExtractApplies({ ...zip, importLayout: "store" })).toBe(false);
    expect(
      importExtractApplies({
        ...zip,
        importLayout: "store",
        importOtherItems: 2,
        importVaultOnly: false,
      }),
    ).toBe(true);
    expect([folder, document].map(importExtractApplies)).toEqual([false, false]);
  });

  it("makes a new store of everything but a vault copy", () => {
    expect(createVaultMakesNewStore({ source: "scratch" })).toBe(true);
    expect([sevenZip, document].map(createVaultMakesNewStore)).toEqual([true, true]);
    expect(createVaultMakesNewStore({ ...zip, importLayout: "files" })).toBe(true);
    expect(createVaultMakesNewStore({ ...zip, importRejected: true })).toBe(true);
    expect(createVaultMakesNewStore({ ...folder, importLayout: "files" })).toBe(true);
    expect(createVaultMakesNewStore({ ...folder, importLayout: "store" })).toBe(false);
    expect(
      createVaultMakesNewStore({ ...folder, importLayout: "store", importVaultOnly: false }),
    ).toBe(true);
    // Nobody knows yet, or core could not tell.
    expect([zip, folder, backup].map(createVaultMakesNewStore)).toEqual([false, false, false]);
    expect(createVaultMakesNewStore({ ...zip, importProbeFailed: true })).toBe(false);
  });

  it("copies a folder's files when it holds no vault, or its switch is off", () => {
    expect(importCopiesFolder({ ...folder, importLayout: "files" })).toBe(true);
    const vault = { ...folder, importLayout: "store" as const, importOtherItems: 2 };
    expect(importCopiesFolder({ ...vault, importVaultOnly: false })).toBe(true);
    // Not before core answers, nor when it cannot.
    const unknown = { ...folder, importProbeFailed: true };
    for (const draft of [folder, unknown, vault, document, sevenZip, zip]) {
      expect(importCopiesFolder(draft)).toBe(false);
    }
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
    importLayout: "files",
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

  it("does not show on an encrypted vault, copied or taken in as files", () => {
    const store = { ...plainZip, importLayout: "store" as const, importCarriesWorkspace: false };
    expect(importKeepWorkspaceApplies(store)).toBe(false);
    expect(importKeepSettingsApplies(store)).toBe(false);
    // As files, the vault's settings are not the new vault's.
    const asFiles = { ...store, importOtherItems: 1, importVaultOnly: false };
    expect(importExtractApplies(asFiles)).toBe(true);
    expect(importKeepSettingsApplies(asFiles)).toBe(false);
    expect(importUsesCarriedSettings(asFiles)).toBe(false);
  });

  it("sends the layout choice with a .7z and a .zip of files only", () => {
    expect(createVaultImportPackage(sevenZip, "secret")?.keepWorkspace).toBe(true);
    expect(createVaultImportPackage(plainZip, "secret")?.keepWorkspace).toBe(true);
    expect(
      createVaultImportPackage({ ...plainZip, importKeepWorkspace: false }, "secret")
        ?.keepWorkspace,
    ).toBe(false);
    expect(
      createVaultImportPackage({ ...plainZip, importLayout: "store" }, "secret")?.keepWorkspace,
    ).toBeUndefined();
  });

  it("offers the carried backups only on a store copy that carries some", () => {
    const store = { ...plainZip, importLayout: "store" as const, importBackupCount: 2 };
    expect(importKeepBackupsApplies(store)).toBe(true);
    expect(importKeepBackupsApplies({ ...store, importBackupCount: 0 })).toBe(false);
    expect(importKeepBackupsApplies({ ...store, importVaultOnly: false })).toBe(false);
    expect(importKeepBackupsApplies({ ...plainZip, importBackupCount: 2 })).toBe(false);
    expect(importKeepBackupsApplies({ ...sevenZip, importBackupCount: 2 })).toBe(false);
    expect(importKeepBackupsApplies({ ...store, importKind: "backup" })).toBe(false);
  });

  it("sends the backups choice only with a store copy that carries some, on by default", () => {
    const store = { ...plainZip, importLayout: "store" as const, importBackupCount: 2 };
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
    expect(importUsesCarriedSettings({ ...plainZip, importLayout: "store" })).toBe(true);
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
          importLayout: "files",
        }),
      ),
    ).toBe(false);
    expect(createVaultSettingsLocked(createVaultDraftFixture())).toBe(false);
  });

  it("lets the person walk past the locked name, then asks for it once it can be typed", () => {
    expect(validateCreateVaultStep("name", sevenZip, [])).toEqual([]);
    expect(
      validateCreateVaultStep("name", { ...sevenZip, archivePasswordValidated: true }, []),
    ).toEqual(["empty"]);
    expect(canSubmitCreateVault(sevenZip, [])).toBe(false);
  });

  it("shows the locked steps as waiting, not ready, until the test passes", () => {
    const status = (step: CreateVaultStepId, draft: CreateVaultDraft) =>
      getCreateVaultStepStatus(step, draft, [], new Set(), false);
    expect(status("name", sevenZip)).toBe("waiting");
    expect(status("settings", sevenZip)).toBe("waiting");
    expect(status("password", sevenZip)).toBe("incomplete");
    expect(status("settings", { ...sevenZip, archivePasswordValidated: true })).toBe("ready");
  });
});
