import { describe, expect, it } from "vitest";
import { vaultRowFixture } from "../../vault/tests/fixtures.shared";
import { vaultImportIntoMenuShown } from "../menu";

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
