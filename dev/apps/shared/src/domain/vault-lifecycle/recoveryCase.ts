import type { I18nKey } from "../../i18n/catalog";
import type { VaultRow } from "../vault/types";
import type { PlainLeftover } from "../vault-plain/types";

/**
 * What a vault in recovery asks of the person before its unlock window, as
 * its recovery window shows it, and so its way out. The first that holds wins:
 * - `loading`: a leftover plain-text folder is on record and its lookup has
 *   not answered yet. Nothing is offered.
 * - `remove_folder`: that folder is still there. The wipe is the only step.
 * - `finish_password_change`: a password change left files on an earlier
 *   key. Finish, on the Password screen, or an unlock that leaves it.
 * - `import_unfinished`: an error after files got in, a quit, or a crash cut
 *   off the import that filled the vault. An unlock keeps the files it got
 *   in, or the vault is deleted.
 * - `password_change_pending`: a password change did not finish. The unlock
 *   asks for the new password.
 */
export type VaultRecoveryCase =
  | "loading"
  | "remove_folder"
  | "finish_password_change"
  | "import_unfinished"
  | "password_change_pending";

/**
 * The recovery case of `vault`. `leftover` is its plain-text leftover as
 * looked up (`undefined` while the lookup runs, `null` for none): a leftover
 * follows its record, whatever the vault's mode says. `null` when the unlock
 * window is the way on: it offers the rebuild of a lost header, and the row
 * itself tells of a folder this device cannot reach.
 */
export function vaultRecoveryCase(
  vault: Pick<VaultRow, "plainLeftover" | "passwordChange" | "importUnfinished">,
  leftover: PlainLeftover | null | undefined,
): VaultRecoveryCase | null {
  if (vault.plainLeftover === true && leftover === undefined) return "loading";
  if (leftover?.found === true) return "remove_folder";
  if (vault.passwordChange === "unfinished") return "finish_password_change";
  if (vault.importUnfinished === true) return "import_unfinished";
  if (vault.passwordChange === "pending") return "password_change_pending";
  return null;
}

/**
 * The line at the top of the unlock window, until an error shows there: a
 * password change that did not finish, or a vault Upriv did not lock the last
 * time (`uncleanClose`).
 */
export function unlockNoticeKey(
  vault: Pick<VaultRow, "passwordChange" | "uncleanClose">,
): I18nKey | null {
  if (vault.passwordChange === "pending") return "unlock.password_change_pending";
  return vault.uncleanClose === true ? "unlock.unclean_close" : null;
}
