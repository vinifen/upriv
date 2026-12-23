import { describe, expect, it } from "vitest";
import { createVaultNewPassword, createVaultPasswords, createVaultSetsPassword } from "../password";
import { createVaultDraftFixture } from "./fixtures";

describe("createVaultSetsPassword", () => {
  it("asks for a new password from scratch and for a files import", () => {
    expect(createVaultSetsPassword(createVaultDraftFixture())).toBe(true);
    const files = createVaultDraftFixture([], {
      source: "import",
      importShape: "directory",
      importFileName: "Photos",
      importFilePath: "/home/me/Photos",
      importLayout: "files",
    });
    expect(createVaultSetsPassword(files)).toBe(true);
    // A vault that goes in as files is another vault's files.
    expect(
      createVaultSetsPassword({ ...files, importLayout: "store", importVaultOnly: false }),
    ).toBe(true);
  });

  it("keeps the password a backup, or a vault in a .zip or a folder, already has", () => {
    const backup = createVaultDraftFixture([], { source: "import", importKind: "backup" });
    expect(createVaultSetsPassword(backup)).toBe(false);
    const storeZip = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes-upriv.zip",
      importFilePath: "/home/me/Notes-upriv.zip",
      importLayout: "store",
    });
    expect(createVaultSetsPassword(storeZip)).toBe(false);
    expect(
      createVaultSetsPassword({
        ...storeZip,
        importShape: "directory",
        importFileName: "Notes-upriv",
        importFilePath: "/home/me/Notes-upriv",
      }),
    ).toBe(false);
  });

  it("asks for none until core has looked into what was chosen", () => {
    const folder = createVaultDraftFixture([], {
      source: "import",
      importShape: "directory",
      importFileName: "Photos",
      importFilePath: "/home/me/Photos",
    });
    expect(createVaultSetsPassword(folder)).toBe(false);
  });

  it("asks a .7z's vault for a password of its own only when it takes one", () => {
    const sevenZip = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes-sevenzip.7z",
      importFilePath: "/home/me/Notes-sevenzip.7z",
    });
    expect(createVaultSetsPassword(sevenZip)).toBe(false);
    expect(createVaultSetsPassword({ ...sevenZip, vaultPasswordChoice: "own" })).toBe(true);
    // One with no password gives the vault none to share, whatever the choice says.
    expect(createVaultSetsPassword({ ...sevenZip, archivePasswordValidated: true })).toBe(true);
  });
});

describe("the passwords a finished wizard hands over", () => {
  const sevenZip = createVaultDraftFixture([], {
    source: "import",
    importFileName: "Notes-sevenzip.7z",
    importFilePath: "/home/me/Notes-sevenzip.7z",
    archivePassword: "file-pass",
    password: "vault-pass",
    passwordConfirm: "vault-pass",
  });

  it("seals a .7z's vault with the .7z's password, or with its own", () => {
    expect(createVaultPasswords(sevenZip)).toEqual({ vault: "file-pass", archive: "file-pass" });
    expect(createVaultNewPassword(sevenZip)).toBe("file-pass");
    const own = { ...sevenZip, vaultPasswordChoice: "own" } as const;
    expect(createVaultPasswords(own)).toEqual({ vault: "vault-pass", archive: "file-pass" });
    expect(createVaultNewPassword(own)).toBe("vault-pass");
  });

  it("seals the vault of a .7z with no password with the one typed for it", () => {
    const open = { ...sevenZip, archivePassword: "", archivePasswordValidated: true };
    expect(createVaultPasswords(open)).toEqual({ vault: "vault-pass" });
    expect(createVaultNewPassword(open)).toBe("vault-pass");
  });

  it("gives every other source one password, and a copy none of its own", () => {
    const scratch = createVaultDraftFixture([], { password: "vault-pass" });
    expect(createVaultPasswords(scratch)).toEqual({ vault: "vault-pass" });
    const storeZip = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes-upriv.zip",
      importFilePath: "/home/me/Notes-upriv.zip",
      importLayout: "store",
      password: "",
    });
    expect(createVaultNewPassword(storeZip)).toBeNull();
    expect(createVaultPasswords(storeZip)).toEqual({ vault: "" });
  });
});
