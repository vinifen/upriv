import type { I18nKey } from "../../../i18n/catalog";
import { isVaultErrorCode, type VaultErrorCode } from "./codes";

/** User-facing: maps upriv-core wire codes → i18n keys. Keep in sync with `locales/*.json`. */
export const VAULT_ERROR_I18N_KEYS = {
  vault_not_found: "error.vault_not_found",
  wrong_password: "error.wrong_password",
  password_outdated: "error.password_outdated",
  password_change_interrupted: "error.password_change_interrupted",
  vault_header_unreadable: "error.vault_header_unreadable",
  vault_already_open: "error.vault_already_open",
  vault_not_open: "error.vault_not_open",
  vault_already_exists: "error.vault_already_exists",
  vault_name_taken: "vault.create.error.duplicate",
  vault_name_not_on_drive: "error.vault_name_not_on_drive",
  vault_unlock_blocked: "error.vault_unlock_blocked",
  insufficient_ram: "error.insufficient_ram",
  key_not_reproducible: "error.key_not_reproducible",
  insufficient_ram_export: "error.insufficient_ram_export",
  insufficient_ram_import: "error.insufficient_ram_import",
  vault_store_invalid: "error.vault_store_invalid",
  vault_session_broken: "error.vault_session_broken",
  vault_drive_lost: "error.vault_drive_lost",
  vault_groups_invalid: "error.vault_groups_invalid",
  vault_group_not_found: "error.vault_group_not_found",
  plain_destination_invalid: "error.plain_destination_invalid",
  plain_leftover: "error.plain_leftover",
  vault_plain_elsewhere: "error.vault_plain_elsewhere",
  device_unknown: "error.device_unknown",
  plain_names_unsupported: "error.plain_names_unsupported",
  plain_space_short: "error.plain_space_short",
  plain_folder_unwritable: "error.plain_folder_unwritable",
  plain_folder_lost: "error.plain_folder_lost",
  vault_settings_busy: "error.vault_settings_busy",
  vault_settings_invalid: "error.vault_settings_invalid",
  vault_path_not_found: "error.vault_path_not_found",
  vault_path_exists: "error.vault_path_exists",
  vault_file_too_large: "error.vault_file_too_large",
  vault_file_unreadable: "error.vault_file_unreadable",
  vault_unclaimed_not_found: "error.vault_unclaimed_not_found",
  vault_unclaimed_in_use: "error.vault_unclaimed_in_use",
  vault_index_unreadable: "error.vault_index_unreadable",
  vault_rebuild_not_needed: "error.vault_rebuild_not_needed",
  password_change_space_short: "error.password_change_space_short",
  password_change_file_unread: "error.password_change_file_unread",
  vault_deleting: "error.vault_deleting",
  vault_import_unfinished: "error.vault_import_unfinished",
  vault_not_importing: "error.vault_not_importing",
  vault_open_elsewhere: "error.vault_open_elsewhere",
  vault_mount_failed: "error.vault_mount_failed",
  vault_mount_unsupported: "error.vault_mount_unsupported",
  import_archive_not_found: "error.import_archive_not_found",
  import_archive_invalid: "error.import_archive_invalid",
  import_source_unreadable: "error.import_source_unreadable",
  import_blocked: "error.import_blocked",
  import_unpacks_large: "error.import_unpacks_large",
  import_space_short: "error.import_space_short",
  import_source_gone: "error.import_source_gone",
  vault_must_be_closed: "error.vault_must_be_closed",
  vault_busy: "error.vault_busy",
  password_unchanged: "vault.change_password.same_as_current",
  kdf_unchanged: "vault.change_kdf.same_as_current",
  storage_unchanged: "vault.change_storage.same_as_current",
  plain_export_recovery_unavailable: "error.plain_export_recovery_unavailable",
  plain_export_cleanup_failed: "error.plain_export_cleanup_failed",
  account_folder_unknown: "error.account_folder_unknown",
  export_destination_reserved: "error.export_destination_reserved",
  export_folder_not_found: "error.export_folder_not_found",
  export_space_short: "error.export_space_short",
  export_file_too_large: "error.export_file_too_large",
  backup_in_use: "error.backup_in_use",
  folder_list_invalid: "error.folder_list_invalid",
  folder_path_invalid: "error.folder_path_invalid",
  folder_path_reserved: "error.folder_path_reserved",
  folder_path_duplicate: "error.folder_path_duplicate",
  folder_overlap: "error.folder_overlap",
  folder_inside_upriv_folder: "error.folder_inside_upriv_folder",
  folder_in_use: "error.folder_in_use",
  plain_folder_unreachable: "error.plain_folder_unreachable",
  plain_record_unreadable: "error.plain_record_unreadable",
  file_too_new: "error.file_too_new",
  unlocked_folder_unset: "error.unlocked_folder_unset",
  unlocked_folder_unavailable: "error.unlocked_folder_unavailable",
  vault_mount_driver_missing: "error.vault_mount_driver_missing",
  backup_unavailable: "error.backup_unavailable",
  backup_name_invalid: "error.backup_name_invalid",
  backup_name_too_long: "error.backup_name_too_long",
} as const satisfies Record<VaultErrorCode, I18nKey>;

export type VaultErrorI18nKey = (typeof VAULT_ERROR_I18N_KEYS)[VaultErrorCode];

export function vaultErrorI18nKey(code: string): VaultErrorI18nKey | null {
  if (!isVaultErrorCode(code)) return null;
  return VAULT_ERROR_I18N_KEYS[code];
}

/** Known vault wire code → i18n key (use in UI instead of hardcoded `t("error.…")`). */
export function requireVaultErrorI18nKey(code: VaultErrorCode): VaultErrorI18nKey {
  return VAULT_ERROR_I18N_KEYS[code];
}

const CREDENTIAL_CHALLENGE_KEYS = new Set<I18nKey>([
  VAULT_ERROR_I18N_KEYS.wrong_password,
  VAULT_ERROR_I18N_KEYS.password_outdated,
  VAULT_ERROR_I18N_KEYS.password_change_interrupted,
  VAULT_ERROR_I18N_KEYS.vault_unlock_blocked,
  VAULT_ERROR_I18N_KEYS.insufficient_ram,
  VAULT_ERROR_I18N_KEYS.vault_index_unreadable,
  VAULT_ERROR_I18N_KEYS.vault_header_unreadable,
]);

/**
 * Stay on the password dialog — do not dismiss into the pipeline overlay. A
 * lost index or header stays too: the dialog offers the rebuild with the
 * password typed.
 */
export function isVaultCredentialChallengeI18nKey(key: I18nKey): boolean {
  return CREDENTIAL_CHALLENGE_KEYS.has(key);
}

/** The unlock found the index or the header lost: the dialog offers the rebuild. */
export function offersVaultRebuild(key: I18nKey | null): boolean {
  return (
    key === VAULT_ERROR_I18N_KEYS.vault_index_unreadable ||
    key === VAULT_ERROR_I18N_KEYS.vault_header_unreadable
  );
}

/**
 * A refused vault password (wrong, an earlier one, one that cannot settle a
 * pending change, or the unlock limit): mark the password field, not the
 * form. Password and Unlock effort change, Finish, and a `.7z` export.
 */
export function errorOnPasswordField(key: I18nKey | null): boolean {
  return (
    key === VAULT_ERROR_I18N_KEYS.wrong_password ||
    key === VAULT_ERROR_I18N_KEYS.password_outdated ||
    key === VAULT_ERROR_I18N_KEYS.password_change_interrupted ||
    key === VAULT_ERROR_I18N_KEYS.vault_unlock_blocked
  );
}
