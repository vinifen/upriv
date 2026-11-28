import { describe, expect, it } from "vitest";
import { vaultRowFixture } from "../../vault/tests/fixtures.shared";
import { vaultImportIntoMenuShown } from "../menu";
import { importIntoLanding } from "../source";

describe("importIntoLanding", () => {
  it("names a folder and its first numbered form", () => {
    expect(importIntoLanding({ path: "/home/a/Photos", name: "Photos", kind: "folder" })).toEqual({
      name: "Photos",
      numbered: "Photos_2",
    });
  });

  it("numbers a file before its extension", () => {
    expect(
      importIntoLanding({ path: "/home/a/photo.jpg", name: "photo.jpg", kind: "file" }),
    ).toEqual({ name: "photo.jpg", numbered: "photo_2.jpg" });
  });
});

describe("vaultImportIntoMenuShown", () => {
  it("offers the import on a closed vault only", () => {
    expect(vaultImportIntoMenuShown(vaultRowFixture({ id: "a" }))).toBe(true);
    for (const session of ["open", "closing", "recovery", "creating", "importing"] as const) {
      expect(vaultImportIntoMenuShown(vaultRowFixture({ id: "a", session }))).toBe(false);
    }
    expect(
      vaultImportIntoMenuShown(vaultRowFixture({ id: "a" }), { exportingVaultIds: ["a"] }),
    ).toBe(false);
  });

  it("keeps it while the vault's own import runs, so its window shows it", () => {
    const row = vaultRowFixture({ id: "a" });
    const running = { importingVaultIds: ["a"], importIntoVaultIds: ["a"] };
    expect(vaultImportIntoMenuShown(row, running)).toBe(true);
    // A create that imports holds no window of this kind.
    expect(vaultImportIntoMenuShown(row, { importingVaultIds: ["a"] })).toBe(false);
  });
});
