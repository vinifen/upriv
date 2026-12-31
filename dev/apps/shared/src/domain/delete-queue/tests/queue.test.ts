import { describe, expect, it } from "vitest";
import {
  deleteNowAvailable,
  deleteQueueAccepts,
  deleteQueuePipeline,
  queuedBackupKeys,
  type BackupDeleteItem,
  type DeleteItem,
  type QueuedDelete,
  type RunningDelete,
  type VaultDeleteItem,
} from "..";

function vault(vaultId: string, fields: Partial<VaultDeleteItem> = {}): VaultDeleteItem {
  return {
    kind: "vault",
    vaultId,
    displayName: vaultId,
    mode: "keys",
    outsideBackups: false,
    now: false,
    ...fields,
  };
}

function backups(
  vaultId: string,
  keys: string[],
  fields: Partial<BackupDeleteItem> = {},
): BackupDeleteItem {
  return {
    kind: "backups",
    vaultId,
    displayName: vaultId,
    keys,
    mode: "keys",
    now: false,
    ...fields,
  };
}

function running(item: RunningDelete["item"], fields: Partial<RunningDelete> = {}): RunningDelete {
  return { item, startedAt: 1_000, deleteNowAsked: false, ...fields };
}

function waiting(item: DeleteItem, id: string): QueuedDelete {
  return { ...item, id };
}

describe("deleteQueueAccepts", () => {
  it("takes deletes of other vaults, and other backups of the same vault", () => {
    const queued = [backups("notes", ["data/rotating/a.zip"])];
    expect(deleteQueueAccepts(vault("work"), queued)).toBe(true);
    expect(deleteQueueAccepts(backups("notes", ["data/rotating/b.zip"]), queued)).toBe(true);
    expect(deleteQueueAccepts(backups("work", ["data/rotating/a.zip"]), queued)).toBe(true);
  });

  it("refuses what a delete in the queue already covers", () => {
    // A delete of a vault meets every delete of it or of its backups.
    expect(deleteQueueAccepts(vault("notes"), [backups("notes", ["data/rotating/a.zip"])])).toBe(
      false,
    );
    expect(deleteQueueAccepts(vault("notes"), [vault("notes")])).toBe(false);
    expect(deleteQueueAccepts(backups("notes", ["data/rotating/a.zip"]), [vault("notes")])).toBe(
      false,
    );
    // Backup keys already covered.
    expect(
      deleteQueueAccepts(backups("notes", ["data/rotating/b.zip", "data/rotating/a.zip"]), [
        backups("notes", ["data/rotating/a.zip"]),
      ]),
    ).toBe(false);
    expect(deleteQueueAccepts(backups("notes", []), [])).toBe(false);
  });
});

describe("deleteNowAvailable", () => {
  it("applies to a running delete that overwrites, once", () => {
    expect(deleteNowAvailable(running(vault("notes")))).toBe(true);
    expect(
      deleteNowAvailable(running(backups("notes", ["data/rotating/a.zip"], { mode: "all" }))),
    ).toBe(true);
    expect(deleteNowAvailable(null)).toBe(false);
    // Waiting for its lane, a `none` delete, one asked already, one that began that way.
    expect(deleteNowAvailable(running(vault("notes"), { startedAt: null }))).toBe(false);
    expect(deleteNowAvailable(running(vault("notes", { mode: "none" })))).toBe(false);
    expect(deleteNowAvailable(running(vault("notes"), { deleteNowAsked: true }))).toBe(false);
    expect(deleteNowAvailable(running(vault("notes", { now: true })))).toBe(false);
  });
});

describe("deleteQueuePipeline", () => {
  it("is empty with nothing in the queue", () => {
    expect(deleteQueuePipeline(null, [])).toEqual({
      deletingVaultIds: [],
      deletingBackupsVaultIds: [],
      overwritingDeleteVaultIds: [],
      deleteNowVaultIds: [],
      rowWork: new Map(),
    });
  });

  it("names each vault by its kind of delete, queued with Cancel or running with its clock", () => {
    const pipeline = deleteQueuePipeline(running(vault("notes")), [
      waiting(backups("work", ["data/rotating/a.zip"]), "q1"),
      waiting(backups("work", ["data/rotating/b.zip"]), "q2"),
      waiting(vault("old"), "q3"),
    ]);
    expect(pipeline.deletingVaultIds).toEqual(["notes", "old"]);
    expect(pipeline.deletingBackupsVaultIds).toEqual(["work"]);
    expect(pipeline.overwritingDeleteVaultIds).toEqual(["notes"]);
    expect(pipeline.deleteNowVaultIds).toEqual([]);
    expect(pipeline.rowWork.get("notes")).toEqual({
      startedAt: 1_000,
      timed: true,
      stop: null,
      stoppingSince: null,
    });
    expect(pipeline.rowWork.get("work")).toBeUndefined();
    expect(pipeline.rowWork.get("old")).toEqual({
      startedAt: null,
      timed: true,
      stop: "ready",
      stoppingSince: null,
    });
  });

  it("keeps running and waiting backup deletes off the vault row", () => {
    const pipeline = deleteQueuePipeline(running(backups("notes", ["data/rotating/a.zip"])), [
      waiting(backups("notes", ["data/rotating/b.zip"]), "q1"),
    ]);
    expect(pipeline.rowWork).toEqual(new Map());
    expect(pipeline.overwritingDeleteVaultIds).toEqual([]);
  });

  it("moves the running vault from overwriting to Delete now once asked", () => {
    const asked = deleteQueuePipeline(running(vault("notes"), { deleteNowAsked: true }), []);
    expect(asked.overwritingDeleteVaultIds).toEqual([]);
    expect(asked.deleteNowVaultIds).toEqual(["notes"]);
    const fromStart = deleteQueuePipeline(running(vault("notes", { now: true })), []);
    expect(fromStart.deleteNowVaultIds).toEqual(["notes"]);
    const plain = deleteQueuePipeline(running(vault("notes", { mode: "none" })), []);
    expect(plain.overwritingDeleteVaultIds).toEqual([]);
    expect(plain.deleteNowVaultIds).toEqual([]);
  });
});

describe("queuedBackupKeys", () => {
  it("marks the keys of the vault's backup deletes, running over waiting", () => {
    const covered = queuedBackupKeys("notes", backups("notes", ["data/rotating/a.zip"]), [
      waiting(backups("notes", ["data/rotating/a.zip", "data/rotating/b.zip"]), "q1"),
      waiting(backups("work", ["data/rotating/c.zip"]), "q2"),
      waiting(vault("notes"), "q3"),
    ]);
    expect([...covered.entries()]).toEqual([
      ["data/rotating/a.zip", "running"],
      ["data/rotating/b.zip", "waiting"],
    ]);
    expect(queuedBackupKeys("notes", null, []).size).toBe(0);
    // A running delete of the vault itself covers no backup row.
    expect(queuedBackupKeys("notes", vault("notes"), []).size).toBe(0);
  });
});
