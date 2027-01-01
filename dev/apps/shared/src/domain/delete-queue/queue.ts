import { deleteModeOverwrites, type DeleteMode } from "../delete-mode";
import type { VaultPipelineListStatus, VaultRowWork } from "../vault/types";

/** A delete of a vault, as its window asked. */
export interface VaultDeleteItem {
  kind: "vault";
  vaultId: string;
  /** Its name when the delete was asked, for the toast once the folder is gone. */
  displayName: string;
  mode: DeleteMode;
  outsideBackups: boolean;
  /** Delete now from the start. */
  now: boolean;
}

/** A delete of backups of one vault, as the Backups window asked. */
export interface BackupDeleteItem {
  kind: "backups";
  vaultId: string;
  displayName: string;
  /** The backups' keys (`VaultBackupEntry.key`). */
  keys: readonly string[];
  /**
   * The mode the vault's Overwriting setting says, which core applies: it
   * decides whether Delete now is offered. Core is never sent it.
   */
  mode: DeleteMode;
  /** Delete now from the start. */
  now: boolean;
}

/** One request of the delete queue. Deletes run one at a time, first in first run. */
export type DeleteItem = VaultDeleteItem | BackupDeleteItem;

/** A delete waiting its turn, with the id Cancel names. */
export type QueuedDelete = DeleteItem & { id: string };

/** The delete core runs now, as the queue sees it. */
export interface RunningDelete {
  item: DeleteItem;
  /** When core started it; `null` while it waits for its lane. */
  startedAt: number | null;
  /** Delete now was asked of it. */
  deleteNowAsked: boolean;
}

/**
 * The two would delete the same thing: a delete of a vault meets any delete
 * of that vault or of its backups, and two deletes of backups meet on a key.
 */
export function deletesOverlap(item: DeleteItem, other: DeleteItem): boolean {
  if (item.vaultId !== other.vaultId) return false;
  if (item.kind === "vault" || other.kind === "vault") return true;
  return item.keys.some((key) => other.keys.includes(key));
}

/**
 * `item` may join a queue that holds `queued` (the running delete and the
 * waiting ones): it overlaps none, and a delete of backups names at least one.
 */
export function deleteQueueAccepts(item: DeleteItem, queued: readonly DeleteItem[]): boolean {
  if (item.kind === "backups" && item.keys.length === 0) return false;
  return !queued.some((other) => deletesOverlap(item, other));
}

/**
 * Delete now applies to the running delete: core started it, its mode
 * overwrites, and Delete now was not asked yet, at the start or since.
 */
export function deleteNowAvailable(running: RunningDelete | null): boolean {
  return (
    running !== null &&
    running.startedAt !== null &&
    !running.deleteNowAsked &&
    !running.item.now &&
    deleteModeOverwrites(running.item.mode)
  );
}

/** What the vault list shows of the delete queue (`VaultPipelineListStatus`). */
export type DeleteQueuePipeline = Required<
  Pick<
    VaultPipelineListStatus,
    | "deletingVaultIds"
    | "deletingBackupsVaultIds"
    | "overwritingDeleteVaultIds"
    | "deleteNowVaultIds"
    | "rowWork"
  >
>;

function uniqueVaultIds(items: readonly DeleteItem[], kind: DeleteItem["kind"]): string[] {
  return [...new Set(items.filter((item) => item.kind === kind).map((item) => item.vaultId))];
}

/**
 * The list's pipeline fields from the queue. A waiting vault delete's row says
 * Queued… and its Stop cancels it; the running one counts its time and has
 * no Stop: Delete now, in More options, is how it ends early.
 */
export function deleteQueuePipeline(
  running: RunningDelete | null,
  waiting: readonly QueuedDelete[],
): DeleteQueuePipeline {
  const items: DeleteItem[] = running ? [running.item, ...waiting] : [...waiting];
  const rowWork = new Map<string, VaultRowWork>();
  for (const item of waiting) {
    if (item.kind !== "vault") continue;
    rowWork.set(item.vaultId, { startedAt: null, timed: true, stop: "ready", stoppingSince: null });
  }
  if (running?.item.kind === "vault") {
    rowWork.set(running.item.vaultId, {
      startedAt: running.startedAt,
      timed: true,
      stop: null,
      stoppingSince: null,
    });
  }
  const runningVault = running?.item.kind === "vault" ? [running.item.vaultId] : [];
  const hurried = running !== null && (running.deleteNowAsked || running.item.now);
  return {
    deletingVaultIds: uniqueVaultIds(items, "vault"),
    deletingBackupsVaultIds: uniqueVaultIds(items, "backups"),
    overwritingDeleteVaultIds: deleteNowAvailable(running) ? runningVault : [],
    deleteNowVaultIds: hurried ? runningVault : [],
    rowWork,
  };
}

/** Where a backup of the vault stands in the queue. */
export type QueuedBackupState = "running" | "waiting";

/** What a backup's row says while a delete covers it, or when its delete did not finish. */
export const BACKUP_DELETE_STATE_I18N = {
  running: "vault.status.deleting",
  waiting: "vault.status.queued",
  unfinished: "vault.status.delete_unfinished",
} as const satisfies Record<QueuedBackupState | "unfinished", string>;

/**
 * The backups of `vaultId` that a delete in the queue covers, by key: the
 * Backups window shows them as deleting or queued, and they cannot be
 * chosen again. `running` is the delete core runs.
 */
export function queuedBackupKeys(
  vaultId: string,
  running: DeleteItem | null,
  waiting: readonly QueuedDelete[],
): ReadonlyMap<string, QueuedBackupState> {
  const covered = new Map<string, QueuedBackupState>();
  for (const item of waiting) {
    if (item.kind === "backups" && item.vaultId === vaultId) {
      for (const key of item.keys) covered.set(key, "waiting");
    }
  }
  if (running?.kind === "backups" && running.vaultId === vaultId) {
    for (const key of running.keys) covered.set(key, "running");
  }
  return covered;
}
