import type { I18nKey } from "../../../i18n/catalog";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../constants";
import type { DisplayNameValidationCode } from "../displayName";
import type { ErrorMessage } from "./insufficientRam";

/** User-facing: display/file name validation → i18n. Shared by vault-create and file-tree. */
export const DISPLAY_NAME_ERROR_I18N_KEYS = {
  empty: "vault.name.empty",
  invalid_chars: "vault.name.invalid_chars",
  trailing: "vault.name.trailing",
  reserved: "vault.name.reserved",
  too_long: "vault.name.too_long",
} as const satisfies Record<DisplayNameValidationCode, I18nKey>;

/** What a name breaks, as its field says it. */
export function displayNameErrorMessage(code: DisplayNameValidationCode): ErrorMessage {
  const key = DISPLAY_NAME_ERROR_I18N_KEYS[code];
  return code === "too_long" ? { key, params: { max: VAULT_DISPLAY_NAME_MAX_LENGTH } } : { key };
}
