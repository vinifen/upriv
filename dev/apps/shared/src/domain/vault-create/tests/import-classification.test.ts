import { describe, expect, it } from "vitest";
import { importClassificationFromProbe, ORDINARY_FILES } from "../importClassification";
import { vaultSettingsFixture } from "./fixtures";

/** An answer of `vault_import_probe`. */
const answer = (fields: Record<string, unknown> = {}) => ({
  ok: true,
  kind: "files_zip",
  vaultName: null,
  settingsTooNew: false,
  carriesWorkspace: false,
  backupCount: 0,
  otherItems: 0,
  note: null,
  ...fields,
});

describe("importClassificationFromProbe", () => {
  it("reads a vault as a copy, and everything else as files", () => {
    expect(
      importClassificationFromProbe(
        answer({ kind: "store", vaultName: "Notes", backupCount: 3, otherItems: 2 }),
      ),
    ).toEqual({
      ...ORDINARY_FILES,
      layout: "store",
      vaultName: "Notes",
      backupCount: 3,
      otherItems: 2,
    });
    for (const kind of ["files_zip", "folder", "seven_zip"]) {
      expect(importClassificationFromProbe(answer({ kind }))).toEqual(ORDINARY_FILES);
    }
  });

  it("is null for a wrong .7z password, the one answer that is not ok", () => {
    expect(importClassificationFromProbe({ ok: false })).toBeNull();
    expect(importClassificationFromProbe({})).toBeNull();
  });

  it("keeps the settings, the layout, and the name a file carries", () => {
    const settings = vaultSettingsFixture();
    const found = importClassificationFromProbe(
      answer({
        vaultName: "test",
        carriesWorkspace: true,
        settings,
        kdf: { memoryMib: 1024, passes: 4 },
      }),
    );
    expect(found).toMatchObject({ layout: "files", vaultName: "test", carriesWorkspace: true });
    expect(found?.embedded?.settings.vault).toEqual(settings.vault);
    expect(found?.embedded?.kdf).toEqual({ memoryMib: 1024, passes: 4 });
  });

  it("says when the settings are a newer Upriv's, and what files hold a vault", () => {
    expect(importClassificationFromProbe(answer({ settingsTooNew: true }))?.settingsTooNew).toBe(
      true,
    );
    for (const note of ["several_vaults", "data_folder", "vault_in_7z"]) {
      expect(importClassificationFromProbe(answer({ note }))?.note).toBe(note);
    }
  });

  it("reads a missing or odd value as none", () => {
    expect(
      importClassificationFromProbe({
        ok: true,
        kind: "store",
        vaultName: "",
        backupCount: -1,
        otherItems: "4",
        note: "something else",
      }),
    ).toEqual({ ...ORDINARY_FILES, layout: "store" });
  });
});
