import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { parseVaultListItemWire, parseVaultListResult } from "../parse";

describe("parseVaultListItemWire", () => {
  it("maps camelCase list rows including session and unlock preset", () => {
    const item = parseVaultListItemWire({
      id: "notes",
      displayName: "Notes",
      session: "open",
      storageMode: "encrypted_dir",
      order: 2,
      passwordHint: "hint",
      hidden: true,
      note: "hello",
      lastAccessedAt: "2026-09-11T12:00:00.000Z",
      unlockPreset: "32mib",
    });
    expect(item).toMatchObject({
      id: "notes",
      displayName: "Notes",
      session: "open",
      storageMode: "encrypted_dir",
      order: 2,
      passwordHint: "hint",
      hidden: true,
      note: "hello",
      lastAccessedAt: "2026-09-11T12:00:00.000Z",
      lastAccessedWhen: "",
      unlockPreset: "32mib",
    });
  });

  it("reads a vault an import fills, and one in recovery for a cut-off import", () => {
    const row = (wire: Record<string, unknown>) =>
      parseVaultListItemWire({
        id: "notes",
        displayName: "Notes",
        storageMode: "encrypted_dir",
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

  it("rejects an unknown unlock preset instead of defaulting to 256mib", () => {
    expect(() =>
      parseVaultListItemWire({
        id: "notes",
        displayName: "Notes",
        unlockPreset: "256MiB",
      }),
    ).toThrow(RpcError);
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
  it("reads the vaults array", () => {
    const rows = parseVaultListResult({
      vaults: [{ id: "a", displayName: "A" }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("a");
  });

  it("rejects a missing vaults array", () => {
    expect(() => parseVaultListResult({})).toThrow(RpcError);
  });
});
