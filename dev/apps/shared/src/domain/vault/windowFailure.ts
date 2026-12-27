import type { I18nKey } from "../../i18n/catalog";
import { isRpcError } from "../core-rpc/errors";
import { VAULT_ERROR_CODES } from "./errors/codes";
import { errorOnPasswordField } from "./errors/messages";

/** Why the job a window started failed, where the window shows it. */
export interface WindowFailure {
  /** Core refused the vault password: marked on that field until it is edited. */
  passwordError: string | null;
  /** Any other reason: above the window's buttons until something in it changes. */
  reason: string | null;
}

/**
 * The last failure as the window of `shownVaultId` shows it: nothing when the
 * job was another vault's. `read` gives an error's text and that text's key.
 */
export function windowFailure(
  failure: { target: { vaultId: string }; error: unknown } | null,
  shownVaultId: string | null,
  read: (error: unknown) => { key: I18nKey; message: string },
): WindowFailure {
  if (!failure || failure.target.vaultId !== shownVaultId) {
    return { passwordError: null, reason: null };
  }
  const { key, message } = read(failure.error);
  return errorOnPasswordField(key)
    ? { passwordError: message, reason: null }
    : { passwordError: null, reason: message };
}

/**
 * The window that started a job of `vaultId` shows why it failed. A window
 * closed or on another vault cannot, and one whose vault is gone goes with
 * it: a toast says it then.
 */
export function windowShowsFailure(
  error: unknown,
  vaultId: string,
  shownVaultId: string | null,
): boolean {
  if (shownVaultId !== vaultId) return false;
  return !(isRpcError(error) && error.code === VAULT_ERROR_CODES.NOT_FOUND);
}
