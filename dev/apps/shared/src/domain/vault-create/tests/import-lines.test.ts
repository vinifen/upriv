import { describe, expect, it } from "vitest";
import { createVaultPasswordIntro, importNoteLine, importSourceLines } from "../importLines";
import type { CreateVaultDraft } from "../types";
import { createVaultDraftFixture } from "./fixtures";

const chosen = (fileName: string, overrides: Partial<CreateVaultDraft> = {}) =>
  createVaultDraftFixture([], {
    source: "import",
    importFileName: fileName,
    importFilePath: `/tmp/${fileName}`,
    ...overrides,
  });
const zip = (overrides?: Partial<CreateVaultDraft>) => chosen("Notes.zip", overrides);
const sevenZip = (overrides?: Partial<CreateVaultDraft>) => chosen("Notes.7z", overrides);
const folder = (overrides?: Partial<CreateVaultDraft>) =>
  chosen("Notes", { importShape: "directory", ...overrides });

const keys = (draft: CreateVaultDraft) => importSourceLines(draft).map((line) => line.key);

describe("importSourceLines", () => {
  it("says nothing until core has looked into a .zip or a folder, or when it cannot", () => {
    for (const draft of [zip(), folder()]) {
      expect(keys(draft)).toEqual([]);
      expect(keys({ ...draft, importProbeFailed: true })).toEqual([]);
    }
    expect(keys(zip({ importRejected: true }))).toEqual([]);
    expect(keys(createVaultDraftFixture())).toEqual([]);
  });

  it("names the vault a .zip or a folder holds, when its settings name it", () => {
    for (const draft of [zip, folder]) {
      const vault = { importLayout: "store", importVaultName: "My Notes" } as const;
      expect(importSourceLines(draft({ ...vault, importCarriesSettings: true }))).toEqual([
        {
          key: "vault.create.option.import_vault_note",
          params: { name: "My Notes" },
          warning: false,
        },
      ]);
      // Its folder's name is not the vault's own.
      expect(keys(draft(vault))).toEqual(["vault.create.option.import_vault_plain_note"]);
      expect(keys(draft({ ...vault, importSettingsTooNew: true }))).toEqual([
        "vault.create.option.import_vault_plain_note",
        "vault.create.keep_settings_too_new",
      ]);
    }
  });

  it("warns about a .7z, and says when it has no password", () => {
    expect(importSourceLines(sevenZip())).toEqual([
      { key: "vault.create.option.import_7z_warn", warning: true },
    ]);
    expect(keys(sevenZip({ archivePasswordValidated: true }))).toEqual([
      "vault.create.option.import_7z_no_password",
    ]);
  });

  it("tells a plain-text export from any other .zip of files", () => {
    const files = zip({ importLayout: "files" });
    expect(keys(files)).toEqual(["vault.create.option.import_files_zip_note"]);
    expect(keys({ ...files, importCarriesSettings: true })).toEqual([
      "vault.create.option.import_plain_zip_note",
    ]);
    expect(keys({ ...files, importCarriesSettings: true, importKeepSettings: false })).toEqual([
      "vault.create.option.import_files_zip_note",
    ]);
  });

  it("says a folder with no vault goes in as files", () => {
    expect(importSourceLines(folder({ importLayout: "files" }))).toEqual([
      { key: "vault.create.option.import_folder_note", warning: false },
    ]);
  });

  it("says a vault goes in as files once its switch is off", () => {
    const vault = { importLayout: "store", importOtherItems: 2, importVaultOnly: false } as const;
    expect(keys(zip({ ...vault, importCarriesSettings: true }))).toEqual([
      "vault.create.option.import_files_zip_note",
    ]);
    expect(keys(folder(vault))).toEqual(["vault.create.option.import_folder_note"]);
  });

  it("says how to bring in the vault that files hold", () => {
    const files = { importLayout: "files" } as const;
    expect(importSourceLines(zip({ ...files, importNote: "several_vaults" }))).toEqual([
      { key: "vault.create.option.import_files_zip_note", warning: true },
      { key: "vault.create.option.import_several_vaults_note", warning: true },
    ]);
    expect(keys(folder({ ...files, importNote: "data_folder" }))).toEqual([
      "vault.create.option.import_folder_note",
      "vault.create.option.import_data_folder_note",
    ]);
    expect(
      importNoteLine(sevenZip({ importNote: "vault_in_7z", archivePasswordValidated: true })),
    ).toEqual({ key: "vault.create.option.import_7z_vault_note", warning: true });
  });

  it("gives no such advice about an archive kept as one file", () => {
    for (const draft of [
      zip({ importLayout: "files", importNote: "several_vaults", importExtract: false }),
      sevenZip({
        importNote: "vault_in_7z",
        archivePasswordValidated: true,
        importExtract: false,
      }),
    ]) {
      expect(importSourceLines(draft)).toEqual([]);
    }
  });
});

describe("createVaultPasswordIntro", () => {
  it("says which password the step asks for", () => {
    const intro = (draft: CreateVaultDraft) => createVaultPasswordIntro(draft).key;
    expect(intro(createVaultDraftFixture())).toBe("vault.create.password_scratch_intro");
    expect(intro(chosen("notes.pdf"))).toBe("vault.create.password_wrap_intro");
    expect(intro(folder({ importLayout: "files" }))).toBe("vault.create.password_wrap_intro");
    expect(intro(zip({ importLayout: "files" }))).toBe("vault.create.password_files_intro");
    expect(intro(sevenZip())).toBe("vault.create.password_import_intro");
    expect(intro(sevenZip({ archivePasswordValidated: true }))).toBe(
      "vault.create.option.import_7z_no_password",
    );
    expect(intro(sevenZip({ importExtract: false }))).toBe("vault.create.password_wrap_intro");
  });

  it("asks for none for a vault, which keeps its own", () => {
    for (const draft of [
      zip({ importLayout: "store" }),
      folder({ importLayout: "store" }),
      chosen("20260528120000-notes.zip", { importKind: "backup" }),
    ]) {
      expect(createVaultPasswordIntro(draft).key).toBe("vault.create.password_import_copy_intro");
    }
  });

  it("says why it asks for none yet while the choice is not known", () => {
    expect(createVaultPasswordIntro(folder()).key).toBe("vault.create.error.import_pending");
    expect(createVaultPasswordIntro(zip({ importProbeFailed: true })).key).toBe(
      "error.import_archive_not_found",
    );
    expect(createVaultPasswordIntro(zip({ importProbeFailed: true, importTooNew: true })).key).toBe(
      "error.file_too_new",
    );
  });
});
