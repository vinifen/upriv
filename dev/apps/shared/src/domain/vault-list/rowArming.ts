import type { I18nKey } from "../../i18n/catalog";
import {
  isVaultOpenResumeTarget,
  isVaultPipelineDisplayBusy,
  type VaultDisplayStatus,
  type VaultPipelineListStatus,
  type VaultRowWork,
} from "../vault";

/**
 * Two-press buttons on a vault row: the first press arms the button (it turns
 * red and pulses), a second press within `ROW_ARM_WINDOW_MS` runs it. Stop,
 * and Cancel of a waiting delete, ask for the second press while
 * `ui.lifecycle_confirm_stop` is on, Lock while `ui.lifecycle_confirm_lock`
 * is on. Unlock never does: it only opens its password window.
 */

/** A second press sooner than this is the same double click, not a confirmation. */
export const ROW_ARM_CONFIRM_AFTER_MS = 400;

/** An armed button goes back to normal after this long without a second press. */
export const ROW_ARM_WINDOW_MS = 4_000;

/**
 * Presses are ignored this long after a row button changed what it does
 * (Export → Stop, Stop → Unlock), so a quick second press never lands on the
 * new action.
 */
export const ROW_ROLE_GUARD_MS = 500;

/** What a press on a row button does. */
export type RowPress = "ignore" | "arm" | "run";

export interface RowPressInput {
  now: number;
  /** This button asks for a second press. */
  twoStep: boolean;
  /** When this button was armed; `null` while it is not. */
  armedAt: number | null;
  /** When the button last changed what it does; `null` if it never did. */
  roleChangedAt: number | null;
}

/**
 * What the open/close button of a vault row does now. Work the row can stop
 * puts Stop in its place: `stop`, then `stop_final` in the step it cannot
 * stop, and `stopping` once asked. A delete waiting in the queue puts Cancel
 * there (`cancel`), since nothing was touched for it. `busy` is work without
 * a row Stop (a close, a running delete). A delete that did not finish puts
 * Continue there (`continue_delete`). A row a newer Upriv's file holds reads
 * Needs a newer Upriv there, and does nothing (`too_new`).
 */
export type VaultRowButtonRole =
  | "unlock"
  | "unlock_disabled"
  | "lock"
  | "busy"
  | "stop"
  | "cancel"
  | "stop_final"
  | "stopping"
  | "continue_delete"
  | "too_new";

export function vaultRowButtonRole(
  status: VaultDisplayStatus,
  work: VaultRowWork | null | undefined,
  /** `isVaultDeleteUnfinished`: the row is `deleting` and no delete of it runs. */
  deleteUnfinished = false,
  /** `VaultRowControls.tooNew`. */
  tooNew = false,
): VaultRowButtonRole {
  if (tooNew) return "too_new";
  if (status === "deleting_backups") return "unlock_disabled";
  if (work?.stop === "cancel") return "cancel";
  // A running delete has no row Stop, so a delete row's Stop is a waiting one's.
  if (work?.stop === "ready") {
    return status === "deleting" ? "cancel" : "stop";
  }
  if (work?.stop === "final") return "stop_final";
  if (work?.stop === "stopping") return "stopping";
  if (status === "open") return "lock";
  if (status === "deleting" && deleteUnfinished) return "continue_delete";
  if (isVaultPipelineDisplayBusy(status)) return "busy";
  return "unlock";
}

/**
 * What a click on the row itself (outside its buttons) does. A row click never
 * locks, stops, or cancels — those stay on the row's own button. An open vault
 * opens its file manager, a closed or recovery vault opens Unlock, and active
 * work reopens its own window whenever one exists. A row a newer Upriv's file
 * holds opens nothing.
 */
export type VaultRowClick =
  | "file_manager"
  | "unlock"
  | "resume_unlock"
  | "settings_password"
  | "settings_kdf"
  | "settings_storage"
  | "export"
  | "data_folder"
  | "import_into"
  | "backups"
  | "delete"
  | null;

export function vaultRowClick(
  status: VaultDisplayStatus,
  vaultId: string,
  pipeline: VaultPipelineListStatus = {},
  /** `VaultRowControls.tooNew`. */
  tooNew = false,
): VaultRowClick {
  if (tooNew) return null;
  switch (status) {
    case "open":
      return "file_manager";
    case "closed":
    case "recovery":
      return "unlock";
    case "opening":
      return "resume_unlock";
    case "queued":
      return isVaultOpenResumeTarget(status, vaultId, pipeline) ? "resume_unlock" : null;
    case "closing":
      return pipeline.backingUpVaultIds?.includes(vaultId) ? "backups" : null;
    case "changing_password":
      return "settings_password";
    case "changing_kdf":
      return "settings_kdf";
    case "changing_storage":
      return "settings_storage";
    case "exporting":
      if (pipeline.exportingVaultIds?.includes(vaultId)) return "export";
      if (pipeline.dataFolderExporting) return "data_folder";
      return null;
    case "backing_up":
      if (pipeline.passwordChangeVaultIds?.includes(vaultId)) return "settings_password";
      return "backups";
    case "importing":
      return pipeline.importIntoVaultIds?.includes(vaultId) ? "import_into" : null;
    case "deleting":
      return "delete";
    case "deleting_backups":
      return "backups";
    case "creating":
    case "recovering":
      return null;
  }
}

/** The accessible name of the row while a click opens something (`vaultRowClick`). */
export function vaultRowClickLabelKey(click: VaultRowClick): I18nKey | null {
  switch (click) {
    case "file_manager":
      return "action.open_upriv";
    case "unlock":
    case "resume_unlock":
      return "action.unlock";
    case "settings_password":
      return "modal.vault_settings.area.password";
    case "settings_kdf":
      return "modal.vault_settings.area.kdf";
    case "settings_storage":
      return "modal.vault_settings.area.storage";
    case "export":
      return "action.export_vault";
    case "data_folder":
      return "app.menu.data_folder";
    case "import_into":
      return "action.import_into";
    case "backups":
      return "action.backups";
    case "delete":
      return "modal.delete_vault.title";
    case null:
      return null;
  }
}

/** Whether this role waits for a second press, from the two App settings switches. */
export function vaultRowButtonTwoStep(
  role: VaultRowButtonRole,
  ui: { lifecycle_confirm_stop: boolean; lifecycle_confirm_lock: boolean },
): boolean {
  if (role === "stop" || role === "cancel") return ui.lifecycle_confirm_stop;
  if (role === "lock") return ui.lifecycle_confirm_lock;
  return false;
}

export function rowPress({ now, twoStep, armedAt, roleChangedAt }: RowPressInput): RowPress {
  if (roleChangedAt !== null && now - roleChangedAt < ROW_ROLE_GUARD_MS) return "ignore";
  if (!twoStep) return "run";
  if (armedAt === null || now - armedAt >= ROW_ARM_WINDOW_MS) return "arm";
  if (now - armedAt < ROW_ARM_CONFIRM_AFTER_MS) return "ignore";
  return "run";
}
