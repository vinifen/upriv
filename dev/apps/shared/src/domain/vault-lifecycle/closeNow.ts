import type { I18nKey } from "../../i18n/catalog";
import { DEFAULT_DELETE_MODE, deleteModeOverwrites } from "../delete-mode";
import { storageModeIsPlaintext, type VaultDisplayStatus, type VaultRow } from "../vault/types";

/** Close now asks first while the setting is on. An unsaved editor tab always asks. */
export function closeNowNeedsConfirm(askSetting: boolean, hasUnsavedTabs: boolean): boolean {
  return askSetting || hasUnsavedTabs;
}

/**
 * What Close now gives up for `vault`, as its window lists it. The wipe only
 * exists on a plaintext vault, and the overwrite of what waits only while its
 * Overwriting mode overwrites.
 */
export function closeNowNoticeKeys(
  vault: Pick<VaultRow, "storageMode" | "overwrite">,
): readonly I18nKey[] {
  const plaintext = storageModeIsPlaintext(vault.storageMode);
  return [
    "modal.lock_now.no_backup",
    plaintext ? "modal.lock_now.changes_lost_plain" : "modal.lock_now.changes_lost",
    ...(plaintext ? (["modal.lock_now.not_wiped"] as const) : []),
    ...(deleteModeOverwrites(vault.overwrite ?? DEFAULT_DELETE_MODE)
      ? (["modal.lock_now.not_erased"] as const)
      : []),
  ];
}

/**
 * What the quit's Quit now gives up, for every vault and the work still
 * running. `vaultsOpen` is `null` when the quit could not tell in time: the
 * vault notices then apply to any vault that is open. With neither vaults nor
 * work, a stopped export's wipe can still hold the quit.
 */
export function quitNowNoticeKeys({
  vaultsOpen,
  workRunning,
}: {
  vaultsOpen: boolean | null;
  workRunning: boolean;
}): readonly I18nKey[] {
  const notices: I18nKey[] = [];
  if (workRunning) notices.push("modal.quit_now.stops_work");
  if (vaultsOpen === null) notices.push("modal.quit_now.vaults_unknown");
  if (vaultsOpen !== false) {
    notices.push(
      "modal.quit_now.no_backup",
      "modal.quit_now.changes_lost",
      "modal.quit_now.not_wiped",
      "modal.quit_now.previews",
      "modal.quit_now.not_erased",
    );
  }
  return notices.length ? notices : ["modal.quit_now.wipe_later"];
}

/** A vault Close now can still act on. A waiting close displays `open` here. */
export function closeNowApplies(status: VaultDisplayStatus): boolean {
  return status === "open" || status === "closing";
}
