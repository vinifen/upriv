import { DEFAULT_DELETE_MODE, deleteModeOverwrites, type DeleteMode } from "../delete-mode";
import type { PlainRecord } from "../vault-plain/types";
import type { VaultTooNew } from "../too-new/types";
/**
 * What `vault_list` says of a vault beside closed: open, closing, in
 * recovery (a pending password change included), being deleted (a delete
 * started, and `vault_settings.toml` holds `[deleting]`, or a create or store copy
 * never finished it and the launch sweep removes it), creating (a create or
 * a store copy still makes it), or importing (an import fills it: one that
 * made it, from its unlock on, or one into the vault as it is). Either of the
 * last two may be work this window did not start, as after a reload.
 */
export type VaultSession = "open" | "closing" | "recovery" | "deleting" | "creating" | "importing";

/** Where a vault's password change stands, as its header says in the clear. */
export type PasswordChangeState = "none" | "pending" | "unfinished";

/**
 * Storage mode from `vault_settings.toml` → `[storage] mode`.
 *
 * - `encrypted` — default. Rest = `store/`. While open: decrypt in RAM
 *   (FUSE/WinFsp on desktop; in-app file manager on mobile).
 * - `plain_text` — rest = `store/`. While open: plaintext in the vault's
 *   unlocked folder on disk (wipe on close).
 */
export type StorageMode = "encrypted" | "plain_text";

export const STORAGE_MODES = ["encrypted", "plain_text"] as const satisfies readonly StorageMode[];

/** `plain_text` writes decrypted bytes under the open mount folder while open. */
export function storageModeIsPlaintext(mode: StorageMode): boolean {
  return mode === "plain_text";
}

/**
 * Unified display status for list rows.
 * Derived from session + recovery. On disk the vault is closed (lock = close).
 * `creating` / `opening` / `closing` / `queued` are list/runtime badges (row +
 * unlock/lock modal hints), not a full-screen pipeline overlay.
 * `queued` = FIFO job waiting; active job uses opening/closing/creating.
 * `importing` is an import filling the vault: the one that made it, once
 * the create is done, or one into the vault as it is. The vault never reads
 * as open meanwhile.
 * `exporting` / `backing_up` / `changing_password` / `changing_kdf` / `changing_storage` /
 * `importing` / `deleting_backups` are closed-vault work.
 * `recovering` is Delete the folder wiping a leftover plain-text folder.
 * `deleting` is a delete of the vault running or waiting, or one that did
 * not finish; `deleting_backups` is a delete of its backups running or waiting.
 * The row names that work and open stays refused until it finishes.
 */
export type VaultDisplayStatus =
  | "open"
  | "closed"
  | "recovery"
  | "recovering"
  | "closing"
  | "opening"
  | "creating"
  | "importing"
  | "queued"
  | "exporting"
  | "backing_up"
  | "changing_password"
  | "changing_kdf"
  | "changing_storage"
  | "deleting"
  | "deleting_backups";

/**
 * In-flight or queued open / close / create (renderer FIFO, not `vault_list`).
 * `openingVaultIds` = active open run only.
 * `queuedVaultIds` = waiting open and close jobs (display `queued`).
 * Waiting create stays in `creatingVaultIds`.
 * `queuedOpenVaultIds` = waiting opens only, so a queued close is not an unlock to resume.
 */
export type VaultPipelineListStatus = {
  openingVaultIds?: readonly string[];
  closingVaultIds?: readonly string[];
  creatingVaultIds?: readonly string[];
  /**
   * An import fills the vault: a create whose job reports its importing step,
   * or a running import into a vault. Displays `importing`, ahead of
   * `creating`, so a create that imports reads Creating…, then Importing….
   */
  importingVaultIds?: readonly string[];
  /**
   * The vault a running import into a vault fills, in `importingVaultIds`
   * too: More options keeps Import, whose window shows it.
   */
  importIntoVaultIds?: readonly string[];
  /** Waiting open and close jobs — display as `queued` until they start. */
  queuedVaultIds?: readonly string[];
  /** Waiting open jobs. Absent means every `queued` row can resume unlock. */
  queuedOpenVaultIds?: readonly string[];
  /**
   * Active close that core reports is overwriting what the vault let go of.
   * Still displays `closing`.
   */
  erasingVaultIds?: readonly string[];
  /**
   * Active close that core reports is deleting old backups, its rotation
   * after the zip. Still displays `closing`.
   */
  rotatingVaultIds?: readonly string[];
  /** Active close that core reports is writing the close backup. Still displays `closing`. */
  backingUpVaultIds?: readonly string[];
  /** Running or waiting closes already told to finish the Close now way. */
  closeNowVaultIds?: readonly string[];
  /** Closed vault whose export is in flight. Displays `exporting`. */
  exportingVaultIds?: readonly string[];
  /**
   * Export data folder is copying every vault into one zip. Every row displays
   * `exporting` and refuses to open until it ends.
   */
  dataFolderExporting?: boolean;
  /** Closed vault whose Back up now zip is in flight. Displays `backing_up`. */
  backupJobVaultIds?: readonly string[];
  /**
   * Vaults whose backups an export or a move is copying, or whose folders of
   * backups follow a rename. Not a display status: the vault stays free, and
   * only its rename and delete wait (`vaultDeleteHold`, edit-policy
   * `backupCopyLocked`).
   */
  backupCopyVaultIds?: readonly string[];
  /** The move of a renamed vault's folders of backups, by vault id: a line of its row. */
  backupsFollowing?: ReadonlyMap<string, BackupsFollowWork>;
  /**
   * Vault whose leftover plain-text folder is being wiped, or whose lost
   * index is being rebuilt. Displays `recovering`.
   */
  recoveringVaultIds?: readonly string[];
  /** Closed vault whose password change, or its Finish, is in flight. */
  passwordChangeVaultIds?: readonly string[];
  /** Closed vault whose Unlock effort change is in flight. */
  kdfChangeVaultIds?: readonly string[];
  /** Closed vault whose Storage change is in flight. */
  storageChangeVaultIds?: readonly string[];
  /** Vault whose delete runs or waits in the delete queue. Displays `deleting`. */
  deletingVaultIds?: readonly string[];
  /**
   * Vault whose backups a delete in the queue deletes, running or waiting.
   * Holds conflicting actions while the row keeps its normal badge.
   */
  deletingBackupsVaultIds?: readonly string[];
  /**
   * The running delete's vault, while its mode overwrites and Delete now was
   * not asked: Delete now is offered.
   */
  overwritingDeleteVaultIds?: readonly string[];
  /** The running delete's vault once Delete now was asked. */
  deleteNowVaultIds?: readonly string[];
  /**
   * The work behind each busy status, by vault id: its clock and what the
   * row's Stop does. A vault with no entry shows its status alone.
   */
  rowWork?: ReadonlyMap<string, VaultRowWork>;
};

/**
 * What the row button does: `cancel` drops a waiting backup, `ready` stops it, `final` is the
 * step it cannot stop (Stop shows disabled), `stopping` waits for core.
 */
export type VaultRowStop = "cancel" | "ready" | "final" | "stopping";

/** The work behind a row's busy status. */
export interface VaultRowWork {
  /**
   * When core started it. `null` while it waits for its turn: the row says
   * Queued… and counts nothing.
   */
  startedAt: number | null;
  /** Show how long it has run. Off for work that is short by nature (an encrypted unlock). */
  timed: boolean;
  /** `null` when the row has no Stop for it: a close stops with Close now. */
  stop: VaultRowStop | null;
  /** When Stop was asked for; the row counts "Stopping…" from here. */
  stoppingSince: number | null;
}

/** The move of a renamed vault's folders of backups, beside the row's own status. */
export interface BackupsFollowWork extends VaultRowWork {
  /** When it was asked for: the line shows once it takes longer than a moment. */
  askedAt: number;
}

/** Work for a row from a core job's state. */
export function vaultRowJobWork(job: {
  startedAt: number | null;
  stoppable: boolean;
  stoppingSince: number | null;
  timed?: boolean;
}): VaultRowWork {
  const stop: VaultRowStop =
    job.stoppingSince !== null ? "stopping" : job.stoppable ? "ready" : "final";
  return {
    startedAt: job.startedAt,
    timed: job.timed ?? true,
    stop,
    stoppingSince: job.stoppingSince,
  };
}

/** The moment the row's counter counts from, or `null` for no counter. */
export function vaultRowWorkClock(work: VaultRowWork | null | undefined): number | null {
  if (!work) return null;
  if (work.stop === "stopping") return work.stoppingSince;
  return work.timed ? work.startedAt : null;
}

export function isVaultPipelineDisplayBusy(status: VaultDisplayStatus): boolean {
  return (
    status === "opening" ||
    status === "closing" ||
    status === "creating" ||
    status === "importing" ||
    status === "queued" ||
    status === "exporting" ||
    status === "backing_up" ||
    status === "recovering" ||
    status === "changing_password" ||
    status === "changing_kdf" ||
    status === "changing_storage" ||
    status === "deleting" ||
    status === "deleting_backups"
  );
}

/**
 * List status where the unlock credential UI can be resumed (active open or
 * waiting open) — the row's button, and a click on the row, while Opening… or Queued….
 */
export function isVaultOpenCredentialResumeStatus(status: VaultDisplayStatus): boolean {
  return status === "opening" || status === "queued";
}

/**
 * Active open, or a waiting open. A waiting close also displays as `queued`,
 * and that row must not reopen the unlock dialog.
 */
export function isVaultOpenResumeTarget(
  status: VaultDisplayStatus,
  vaultId: string,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if (status === "opening") return true;
  if (status !== "queued") return false;
  const waitingOpens = pipeline.queuedOpenVaultIds;
  if (!waitingOpens) return true;
  return waitingOpens.includes(vaultId);
}

/** A close runs or waits on this row, and Close now was not asked for yet. */
export function vaultCloseNowOffered(
  status: VaultDisplayStatus,
  vaultId: string,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if (pipeline.backingUpVaultIds?.includes(vaultId) || pipeline.closeNowVaultIds?.includes(vaultId))
    return false;
  return status === "closing" || isVaultCloseQueued(vaultId, pipeline);
}

/**
 * Delete now in More options: while a delete of the vault
 * runs and overwrites, until it was asked once; and on a delete of the
 * vault that did not finish, while the mode it goes on with overwrites. A
 * waiting delete and a `none` delete have nothing to end early.
 */
export function vaultDeleteNowOffered(
  row: VaultRow,
  status: VaultDisplayStatus,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if (status === "deleting" && pipeline.overwritingDeleteVaultIds?.includes(row.id)) {
    return true;
  }
  return (
    status === "deleting" &&
    isVaultDeleteUnfinished(row, pipeline) &&
    deleteModeOverwrites(row.deleteMode ?? DEFAULT_DELETE_MODE)
  );
}

/** Waiting close. The session is still open until that job starts. */
export function isVaultCloseQueued(
  vaultId: string,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if (!pipeline.queuedVaultIds?.includes(vaultId)) return false;
  if (pipeline.queuedOpenVaultIds?.includes(vaultId)) return false;
  return true;
}

/** Unlock applies: a closed or recovery vault, or a waiting open whose password window can reopen. */
export function isVaultListRowUnlockTarget(status: VaultDisplayStatus): boolean {
  return status === "closed" || status === "recovery" || isVaultOpenCredentialResumeStatus(status);
}

/** Row DTO returned by `vault_list` (SDD §8.2.6). */
export interface VaultRow {
  id: string;
  displayName: string;
  session: VaultSession | null;
  /**
   * The row is closed, and Upriv did not lock the vault the last time: it
   * ended with the vault open, or its encrypted files are not the ones the
   * last lock left. The unlock window says so.
   */
  uncleanClose?: boolean;
  storageMode: StorageMode;
  order?: number;
  /** `[vault] hidden` — omitted from list and pickers unless show-hidden is active. */
  hidden?: boolean;
  /** A plaintext folder from an earlier session waits to be removed. */
  plainLeftover?: boolean;
  /** Backups of this vault are recorded in folders outside the data folder. */
  outsideBackups?: boolean;
  /**
   * The vault's Overwriting setting (`[security] overwrite`): the mode the
   * Delete vault window starts on, and the one the Backups window's delete
   * goes by. Absent reads as `keys`, as core reads a stored one.
   */
  overwrite?: DeleteMode;
  /**
   * The plain-text folders of this vault on record: a leftover to remove, or
   * a folder this device cannot reach, which keeps the vault from opening.
   */
  plainRecords?: PlainRecord[];
  /**
   * A plain-text record of this vault does not read, so no device can tell
   * where its folder is: the vault does not unlock or delete until the
   * person forgets it.
   */
  plainRecordUnreadable?: boolean;
  /** Keys the header holds: one in a steady vault. */
  keyCount?: number;
  /** A password change pending (the row is `recovery`) or not finished. */
  passwordChange?: PasswordChangeState;
  /** The row is `deleting` and no delete of it runs: Continue goes on with it. */
  deleteUnfinished?: boolean;
  /** The mode a delete that started goes on with, while `[deleting]` holds one. */
  deleteMode?: DeleteMode;
  /**
   * The row is `recovery` because an error after files got in, a quit, or a
   * crash cut off the import that filled it: an unlock keeps the files it got
   * in, or the vault is deleted.
   */
  importUnfinished?: boolean;
  /**
   * A file of this vault, or `state.json`, a newer Upriv wrote: the row
   * offers only Info, and Lock while it is open.
   */
  tooNew?: VaultTooNew;
  /**
   * Running core job id when `session` is `creating` or `importing`, so a
   * window that did not start it (e.g. after a reload) can re-attach progress
   * and Stop.
   */
  activeJob?: string | null;
}

/**
 * Session-only status (no in-flight pipeline).
 * UI "Closed" labels must use `resolveVaultListStatus`.
 */
export function resolveVaultDisplayStatus(row: VaultRow): VaultDisplayStatus {
  if (row.session === "creating") return "creating";
  if (row.session === "importing") return "importing";
  if (row.session === "deleting") return "deleting";
  if (row.session === "recovery") return "recovery";
  if (row.session === "closing") return "closing";
  if (row.session === "open") return "open";
  return "closed";
}

/** Whether the vault should have an active file-manager workspace.
 * Eligible ⇔ `session === "open"` on the list DTO (after open `onComplete`).
 * Opening/creating/closing never qualify — there is no “core open, UI still
 * opening” window because the session flips to `open` only when the pipeline finishes.
 */
export function isVaultFileManagerEligible(row: VaultRow): boolean {
  return resolveVaultDisplayStatus(row) === "open";
}

/**
 * Keep an already-open file-manager tab through renderer `closing`.
 * Do not use this to *open* a tab — that stays `isVaultFileManagerEligible`.
 */
export function isVaultFileManagerRetained(row: VaultRow): boolean {
  return row.session === "open" || row.session === "closing";
}

/**
 * True while core may hold the vault's session: open, closing, or an unlock
 * in flight or waiting. This device's unlocked folders keep their rows then.
 */
export function isVaultSessionLive(row: VaultRow, pipeline: VaultPipelineListStatus = {}): boolean {
  const status = resolveVaultListStatus(row, pipeline);
  return status === "open" || status === "closing" || status === "opening" || status === "queued";
}

export function listHasLiveVaultSession(
  vaults: readonly VaultRow[],
  pipeline: VaultPipelineListStatus = {},
): boolean {
  return vaults.some((vault) => isVaultSessionLive(vault, pipeline));
}

/**
 * A delete that is not running: the row is `deleting` from `[deleting]` in
 * its `vault_settings.toml`, and no delete of it runs here or in core. Continue goes
 * on with it.
 */
export function isVaultDeleteUnfinished(
  row: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  return row.deleteUnfinished === true && !pipeline.deletingVaultIds?.includes(row.id);
}

/**
 * A file a newer Upriv wrote (`tooNew`) leaves the row only Info. A row
 * unlocked or locking when that file turned newer keeps its Lock until it
 * is locked.
 */
export function isVaultTooNewHeld(row: VaultRow, status: VaultDisplayStatus): boolean {
  return row.tooNew !== undefined && status !== "open" && status !== "closing";
}

/**
 * A data folder switch is allowed only for **closed** and **recovery**,
 * and for a delete that is not running. Open / opening / closing / creating /
 * queued keep keys or in-flight work on the current root — switching would
 * orphan sessions. No bulk-close helper.
 */
export function isVaultBlockingDataFolderChange(
  row: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  const status = resolveVaultListStatus(row, pipeline);
  if (status === "deleting") return !isVaultDeleteUnfinished(row, pipeline);
  return status !== "closed" && status !== "recovery";
}

export function listHasVaultBlockingDataFolderChange(
  vaults: readonly VaultRow[],
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if ((pipeline.backupCopyVaultIds?.length ?? 0) > 0) return true;
  return vaults.some((vault) => isVaultBlockingDataFolderChange(vault, pipeline));
}

/** List row status including active or queued open/close/create pipelines (runtime only). */
export function resolveVaultListStatus(
  row: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): VaultDisplayStatus {
  if (pipeline.importingVaultIds?.includes(row.id)) return "importing";
  if (pipeline.creatingVaultIds?.includes(row.id)) return "creating";
  if (pipeline.openingVaultIds?.includes(row.id)) return "opening";
  if (pipeline.closingVaultIds?.includes(row.id)) return "closing";
  if (pipeline.queuedVaultIds?.includes(row.id)) return "queued";
  if (pipeline.exportingVaultIds?.includes(row.id) || pipeline.dataFolderExporting) {
    return "exporting";
  }
  if (pipeline.backupJobVaultIds?.includes(row.id)) return "backing_up";
  if (pipeline.recoveringVaultIds?.includes(row.id)) return "recovering";
  if (pipeline.passwordChangeVaultIds?.includes(row.id)) return "changing_password";
  if (pipeline.kdfChangeVaultIds?.includes(row.id)) return "changing_kdf";
  if (pipeline.storageChangeVaultIds?.includes(row.id)) return "changing_storage";
  if (pipeline.deletingVaultIds?.includes(row.id)) return "deleting";
  if (pipeline.deletingBackupsVaultIds?.includes(row.id)) return "deleting_backups";
  return resolveVaultDisplayStatus(row);
}

/** True when list status has no open session and no open/close in flight. Recovery OK. */
export function isVaultDisplayStatusQuiet(status: VaultDisplayStatus): boolean {
  return (
    status !== "open" &&
    status !== "opening" &&
    status !== "closing" &&
    status !== "importing" &&
    status !== "exporting" &&
    status !== "backing_up" &&
    status !== "recovering" &&
    status !== "changing_password" &&
    status !== "changing_kdf" &&
    status !== "changing_storage" &&
    status !== "deleting" &&
    status !== "deleting_backups"
  );
}

/** Why Delete must wait: the vault's own state, or an export or a move of its backups. */
export type VaultDeleteHold = "busy" | "backup_copy";

/**
 * Delete removes the vault folder. Only a closed vault, or one in recovery,
 * may start it (edit-policy `action.delete`), and not while an export or a
 * move copies its backups. `null` when it may start.
 */
export function vaultDeleteHold(
  row: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): VaultDeleteHold | null {
  const status = resolveVaultListStatus(row, pipeline);
  if (status !== "closed" && status !== "recovery") return "busy";
  if (pipeline.backupCopyVaultIds?.includes(row.id)) return "backup_copy";
  return null;
}
