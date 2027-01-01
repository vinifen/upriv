import type { CreateVaultValidationCode } from "./validate";

export type CreateVaultErrorField =
  | "source"
  | "displayName"
  | "archivePassword"
  | "password"
  | "passwordConfirm"
  | "group"
  | "groupName"
  | "unlockedFolder"
  | "backupFolder";

const FIELD_CODES: Record<CreateVaultErrorField, readonly CreateVaultValidationCode[]> = {
  source: [
    "source_missing",
    "import_file_missing",
    "import_pending",
    "import_rejected",
    "import_unreadable",
    "import_file_too_new",
  ],
  displayName: [
    "empty",
    "invalid_chars",
    "trailing",
    "reserved",
    "too_long",
    "reserved_by_upriv",
    "taken",
  ],
  archivePassword: [
    "archive_password_empty",
    "archive_password_untested",
    "archive_password_wrong",
    "archive_password_test_error",
  ],
  password: ["password_empty"],
  passwordConfirm: ["password_mismatch"],
  group: ["group_missing"],
  groupName: ["group_name_empty", "group_name_too_long", "group_name_invalid"],
  unlockedFolder: ["unlocked_folder_row_invalid", "unlocked_folder_unchosen"],
  backupFolder: ["backup_folder_row_invalid"],
};

/** Codes that belong under a specific control — never invent extras. */
export function createVaultErrorsForField(
  errors: readonly CreateVaultValidationCode[],
  field: CreateVaultErrorField,
): CreateVaultValidationCode[] {
  const allowed = new Set<CreateVaultValidationCode>(FIELD_CODES[field]);
  return errors.filter((code) => allowed.has(code));
}
