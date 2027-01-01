import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { parseVaultListItemWire, parseVaultListResult } from "../parse";

describe("parseVaultListItemWire", () => {
  it("maps camelCase list rows including session and unlock effort", () => {
    const item = parseVaultListItemWire({
      id: "notes",
      displayName: "Notes",
      session: "open",
      storageMode: "encrypted",
      order: 2,
      hidden: true,
      lastAccessedAt: "2026-09-11T12:00:00.000Z",
      kdf: { memoryMib: 1536, passes: 4 },
    });
    expect(item).toMatchObject({
      id: "notes",
      displayName: "Notes",
      session: "open",
      storageMode: "encrypted",
      order: 2,
      hidden: true,
      lastAccessedAt: "2026-09-11T12:00:00.000Z",
      lastAccessedWhen: "",
      kdf: { memoryMib: 1536, passes: 4 },
    });
  });

  it("reads a vault an import fills, and one in recovery for a cut-off import", () => {
    const row = (wire: Record<string, unknown>) =>
      parseVaultListItemWire({
        id: "notes",
        displayName: "Notes",
        storageMode: "encrypted",
        order: 1,
        ...wire,
      });
    expect(row({ session: "importing" }).session).toBe("importing");
    expect(row({ session: "importing", activeJob: "job-123" }).activeJob).toBe("job-123");
    expect(row({ session: "importing", activeJob: "  " }).activeJob).toBeNull();
    expect(row({ session: "importing" }).activeJob).toBeNull();
    const cut = row({ session: "recovery", importUnfinished: true });
    expect(cut.session).toBe("recovery");
    expect(cut.importUnfinished).toBe(true);
    expect(row({ session: "recovery" }).importUnfinished).toBe(false);
  });

  it("reads a closed vault that was not locked the last time", () => {
    const row = (fields: Record<string, unknown>) =>
      parseVaultListItemWire({ id: "notes", displayName: "Notes", order: 1, ...fields });
    const ended = row({ session: null, uncleanClose: true });
    expect(ended.session).toBeNull();
    expect(ended.uncleanClose).toBe(true);
    expect(row({ session: null }).uncleanClose).toBe(false);
  });

  it("reads the mode a started delete goes on with, one it does not know as keys", () => {
    const row = (fields: Record<string, unknown>) =>
      parseVaultListItemWire({ id: "notes", displayName: "Notes", ...fields });
    expect(row({ session: "deleting", deleteMode: "all" }).deleteMode).toBe("all");
    expect(row({ session: "deleting", deleteMode: "none" }).deleteMode).toBe("none");
    expect(row({ session: "deleting", deleteMode: "shred" }).deleteMode).toBe("keys");
    expect(row({ session: "deleting", deleteMode: null }).deleteMode).toBeUndefined();
    expect(row({}).deleteMode).toBeUndefined();
  });

  it("reads the Overwriting setting, a missing or unknown one as keys", () => {
    const row = (fields: Record<string, unknown>) =>
      parseVaultListItemWire({ id: "notes", displayName: "Notes", ...fields });
    expect(row({ overwrite: "all" }).overwrite).toBe("all");
    expect(row({ overwrite: "none" }).overwrite).toBe("none");
    expect(row({ overwrite: "shred" }).overwrite).toBe("keys");
    expect(row({}).overwrite).toBe("keys");
  });

  it("collapses extra spaces in displayName", () => {
    const item = parseVaultListItemWire({
      id: "notes",
      displayName: "My    Notes",
    });
    expect(item.displayName).toBe("My Notes");
  });

  it("rejects an unknown storage mode instead of defaulting", () => {
    expect(() =>
      parseVaultListItemWire({
        id: "notes",
        displayName: "Notes",
        storageMode: "not_a_mode",
      }),
    ).toThrow(RpcError);
  });

  it("reads no effort from a header that did not read, and refuses one out of range", () => {
    const row = (kdf: unknown) =>
      parseVaultListItemWire({ id: "notes", displayName: "Notes", kdf });
    expect(row(null).kdf).toBeUndefined();
    expect(row(undefined).kdf).toBeUndefined();
    for (const kdf of [{ memoryMib: 16, passes: 8 }, { memoryMib: 256, passes: 0 }, "256mib"]) {
      expect(() => row(kdf)).toThrow(RpcError);
    }
  });

  it("trims vault id padding to match persisted folder ids", () => {
    const item = parseVaultListItemWire({
      id: "  notes  ",
      displayName: "Notes",
    });
    expect(item.id).toBe("notes");
  });

  it("leaves lastAccessedWhen empty so the UI formats from the ISO stamp", () => {
    const item = parseVaultListItemWire({
      id: "notes",
      displayName: "Notes",
      lastAccessedAt: null,
    });
    expect(item.lastAccessedWhen).toBe("");
    expect(item.lastAccessedAt).toBe("");
    expect(item.session).toBeNull();
  });
});

describe("parseVaultListResult", () => {
  it("reads the vaults array and the notices it carries", () => {
    const { vaults, fileNotices } = parseVaultListResult({
      vaults: [{ id: "a", displayName: "A", plainRecordUnreadable: true }],
      fileNotices: [{ kind: "missing", file: "vault_settings", vaultId: "a" }],
    });
    expect(vaults).toHaveLength(1);
    expect(vaults[0]?.id).toBe("a");
    expect(vaults[0]?.plainRecordUnreadable).toBe(true);
    expect(fileNotices).toEqual([{ kind: "missing", file: "vault_settings", vaultId: "a" }]);
    expect(parseVaultListResult({ vaults: [] }).fileNotices).toEqual([]);
  });

  it("keeps the taken names it knows, and none when the answer holds none", () => {
    const folder = { id: "work", reason: "backups_folder" };
    const vault = { id: "notes", reason: "vault", vault: "Notes" };
    const takenNames = [folder, 3, { id: "trip", reason: "other" }, vault];
    expect(parseVaultListResult({ vaults: [], takenNames }).takenNames).toEqual([folder, vault]);
    expect(parseVaultListResult({ vaults: [] }).takenNames).toEqual([]);
  });

  it("says when some vault is not in the list for its letters", () => {
    expect(parseVaultListResult({ vaults: [], lettersLost: true }).lettersLost).toBe(true);
    expect(parseVaultListResult({ vaults: [] }).lettersLost).toBe(false);
  });

  it("rejects a missing vaults array", () => {
    expect(() => parseVaultListResult({})).toThrow(RpcError);
  });
});
