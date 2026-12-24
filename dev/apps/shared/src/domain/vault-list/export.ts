import type { I18nKey } from "../../i18n/catalog";
import type { VaultSettingsConfig } from "../vault-settings/types";
import type { VaultPipelineListStatus, VaultRow } from "../vault/types";
import { fileNameOfPath } from "../format/fileName";
import { normalizeStoredName } from "../format/storedName";
import { isWindowsReservedName } from "../format/windowsReserved";
import type { JobProgress, JobProgressCopy } from "../jobs/progress";
import { isLifecyclePasswordPresent } from "../vault-create/validate";
import { isContentUri } from "../folder-lists";
import { exportFolderIssue, type ExportFolderIssue } from "../export-folder";
import { PASSWORD_WEAKNESS_I18N_KEYS, type PasswordWeakness } from "../password-weakness";

export type VaultExportFormat = "store_zip" | "seven_zip" | "plain_zip";

/** The formats that decrypt the vault, so the person types its password. */
export type VaultExportPasswordFormat = Exclude<VaultExportFormat, "store_zip">;

/** Ordinary `.zip` of `store/` — not a custom file type (SECURITY-CRYPTO). */
export const DEFAULT_VAULT_EXPORT_FORMAT: VaultExportFormat = "store_zip";

/** The Export window while its file is written: bytes of the vault done of the total. */
export const VAULT_EXPORT_PROGRESS_COPY: JobProgressCopy = {
  measuring: "vault.export.dialog.measuring",
  copying: "vault.export.dialog.progress",
  finishing: "vault.export.dialog.finishing",
};

/**
 * What `.upriv-meta/` carries in a `.7z` or a plain-text `.zip`. A store zip
 * always carries its settings, so it reads only `backups`.
 */
export interface VaultExportInclude {
  /** The file manager layout (`.upriv-workspace.json`). */
  workspace: boolean;
  /** The vault's settings (`config.toml`). */
  settings: boolean;
  /**
   * A store zip carries backups from the selected folders,
   * as they are, beside its vault folder. Read only on a store zip.
   */
  backups: "none" | "in_use" | "all" | "available_in_use" | "available_all";
}

/**
 * An export carries the layout and the settings until a toggle turns one off.
 * Individual exports omit device folder lists. Backups are opt-in.
 */
export const DEFAULT_VAULT_EXPORT_INCLUDE: VaultExportInclude = {
  workspace: true,
  settings: true,
  backups: "none",
};

/** What a vault export wrote. */
export interface VaultExportResult {
  path: string;
  size: number;
  /**
   * Files a `.7z` or plain-text `.zip` holds with zeros where their data was
   * missing or damaged, as the file manager names them (`/docs/a.txt`). Every
   * file goes in, so each one is still found where it was. Empty for a zip of
   * the encrypted vault, which copies it as it is.
   */
  unreadable: string[];
}

/** Wire answer of `vault_export`; null when it is not one. */
export function parseVaultExportResult(raw: unknown): VaultExportResult | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as { path?: unknown; size?: unknown; unreadable?: unknown };
  if (typeof record.path !== "string" || typeof record.size !== "number") return null;
  const unreadable = Array.isArray(record.unreadable)
    ? record.unreadable.filter((path): path is string => typeof path === "string")
    : [];
  return { path: record.path, size: record.size, unreadable };
}

/** Names an export toast lists before it stops counting. */
const UNREADABLE_NAMES_SHOWN = 3;

/**
 * The names of the files an export kept with zeros, for its toast: the first
 * few by file name, then an ellipsis.
 */
export function vaultExportUnreadableNames(unreadable: readonly string[]): string {
  const names = unreadable.slice(0, UNREADABLE_NAMES_SHOWN).map(fileNameOfPath);
  return unreadable.length > UNREADABLE_NAMES_SHOWN ? `${names.join(", ")}, …` : names.join(", ");
}

/** Format + options for `exportToFolder`. A store zip uses only `include.backups`. */
export interface VaultExportRequest {
  format: VaultExportFormat;
  sevenZip?: VaultSettingsConfig["seven_zip"];
  /** Unlocks `store/` so logical files can be decrypted. */
  password?: string;
  /** Encrypts the exported `.7z` file under 7-Zip AES (`sevenZipProtection`). */
  archivePassword?: string;
  /**
   * The exported `.7z` gets no password: anyone who gets the file reads the
   * vault. A `.7z` takes this or `archivePassword`; core refuses neither and both.
   */
  archiveUnencrypted?: boolean;
  include?: VaultExportInclude;
}

/** The `.7z` option's own password, as its choice and fields hold it. */
export interface SevenZipPasswordFields {
  /** The `.7z` takes the vault's password, a new one typed for it, or none. */
  choice: "vault" | "own" | "none";
  /** The new password and its confirmation, read only while `choice` is `own`. */
  password: string;
  confirm: string;
}

/** A `.7z` takes the vault's password until the person chooses a new one. */
export const DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS: SevenZipPasswordFields = {
  choice: "vault",
  password: "",
  confirm: "",
};

/**
 * What the export request says of the `.7z`'s encryption: the password that
 * encrypts it (the vault's, or the new one typed for it), or that it has none.
 */
export function sevenZipProtection(
  vaultPassword: string,
  fields: SevenZipPasswordFields,
): Pick<VaultExportRequest, "archivePassword" | "archiveUnencrypted"> {
  if (fields.choice === "none") return { archiveUnencrypted: true };
  return { archivePassword: fields.choice === "own" ? fields.password : vaultPassword };
}

/**
 * Why the export the person set up is insecure, so Export asks for a second
 * press: a file with no encryption, or a `.7z` whose password is weak. `null`
 * when it is not; a store zip says nothing of the vault's own password.
 */
export function vaultExportRiskKey(
  format: VaultExportFormat,
  archiveChoice: SevenZipPasswordFields["choice"],
  /** Of the password the `.7z` takes. */
  archiveWeakness: PasswordWeakness | null,
): I18nKey | null {
  if (format === "store_zip") return null;
  if (format === "plain_zip" || archiveChoice === "none") {
    return "vault.export.dialog.unencrypted_confirm";
  }
  return archiveWeakness ? PASSWORD_WEAKNESS_I18N_KEYS[archiveWeakness] : null;
}

/**
 * What an export option's More options says on its header, so a choice worth
 * knowing shows while the section is closed: the backups a store zip takes, or
 * that a `.7z` with a password leaves its file names readable.
 */
export function vaultExportOptionsSummaryKey(
  format: VaultExportFormat,
  backups: VaultExportInclude["backups"],
  archiveChoice: SevenZipPasswordFields["choice"],
  encryptFileNames: boolean,
): I18nKey | null {
  if (format === "store_zip") {
    if (backups === "none") return "backup.scope.none";
    return backups === "all" || backups === "available_all"
      ? "backup.scope.all"
      : "backup.scope.active";
  }
  return format === "seven_zip" && archiveChoice !== "none" && !encryptFileNames
    ? "vault.export.dialog.names_readable"
    : null;
}

/**
 * What a `.7z`'s new password still needs: the password, then a confirmation
 * that matches it. `null` once both are in, and while the `.7z` takes the
 * vault's password or none.
 */
export function sevenZipNewPasswordPending(
  fields: SevenZipPasswordFields,
): "archive_password" | "archive_confirm" | null {
  if (fields.choice !== "own") return null;
  if (!isLifecyclePasswordPresent(fields.password)) return "archive_password";
  if (fields.confirm !== fields.password) return "archive_confirm";
  return null;
}

/**
 * Whether an export with no encryption (a plain-text `.zip`, a `.7z` with no
 * password) can go into `folder`. Android's picker only returns a
 * storage-access tree, which lacks durable file identity.
 */
export function unencryptedDestinationAvailable(folder: string, treePicker: boolean): boolean {
  return folder.trim() ? !isContentUri(folder.trim()) : !treePicker;
}

/** The step the chosen export option still needs, first one first. */
export type VaultExportPending =
  "password" | "archive_password" | "archive_confirm" | ExportFolderIssue;

/**
 * What the chosen format still needs before Export can run: the vault
 * password for `.7z` and plain-text `.zip` (checked by the export itself),
 * a `.7z`'s new password and its confirmation when it takes one of its own,
 * then the folder the file goes into. While it is not `null` that option
 * carries the attention border and Export stays off.
 */
export function vaultExportPending(
  format: VaultExportFormat,
  folder: string | null,
  password: string,
  sevenZipPassword: SevenZipPasswordFields = DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS,
): VaultExportPending | null {
  if (format !== "store_zip" && !isLifecyclePasswordPresent(password)) return "password";
  if (format === "seven_zip") {
    const pending = sevenZipNewPasswordPending(sevenZipPassword);
    if (pending) return pending;
  }
  return exportFolderIssue(folder);
}

/** A vault export in flight, as its Export window shows it. */
export interface VaultExportRun {
  format: VaultExportFormat;
  /** The `.7z` being written has no password. */
  archiveUnencrypted?: boolean;
  /** When core started it; `null` while it waits for its lane (queued). */
  startedAt: number | null;
  /** `null` until core first answers `job_status`. */
  progress: JobProgress | null;
  /** When Stop copy was pressed; the export call has not settled yet. `null` until then. */
  stoppingSince: number | null;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_FILENAME_CHARS = /[/\\<>:"|?*\u0000-\u001f\u007f-\u009f]/g;

/**
 * The vault's folder inside an export, and the start of its file name
 * (mirrors Rust `vault_folder_name`). Illegal characters become `_` so
 * `Notes: 2026` stays recognizable instead of collapsing to the generic
 * fallback. Does **not** change the vault `display_name`.
 */
export function vaultFolderName(displayName: string): string {
  const replaced = normalizeStoredName(displayName).replace(UNSAFE_FILENAME_CHARS, "_").trim();
  if (!replaced || replaced === "." || replaced === "..") return "vault";
  if (isWindowsReservedName(replaced)) return "vault";
  return replaced;
}

/** What an export holds, as its file name says (Rust `PackageKind`). */
const EXPORT_KIND_SUFFIX: Record<VaultExportFormat, string> = {
  store_zip: "upriv",
  plain_zip: "plain-text",
  seven_zip: "sevenzip",
};

/**
 * The file an export writes into its folder: the vault's folder name (from
 * the **display name**, not the registry id) and what it holds:
 * `{name}-upriv.zip`, `{name}-plain-text.zip`, `{name}-sevenzip.7z`. Inside,
 * an outer folder named like the file holds the vault in a folder named after
 * its id (with optional `.upriv-meta/` beside it), so renaming the file
 * never renames the vault. While that name is taken core adds the next free
 * `number` after an underscore (`{name}-upriv_2.zip`, `export_stem`,
 * `NumberedExportName`).
 */
export function vaultExportFilename(
  displayName: string,
  format: VaultExportFormat,
  number = 1,
): string {
  const stem = `${vaultFolderName(displayName)}-${EXPORT_KIND_SUFFIX[format]}`;
  const name = number > 1 ? `${stem}_${number}` : stem;
  return format === "seven_zip" ? `${name}.7z` : `${name}.zip`;
}

/**
 * The name core saved the export under when its own name was already in the
 * folder (`{name}-upriv_2.zip`), or `null` when it kept that name.
 * `writtenPath` is the path the export answered with.
 */
export function vaultExportSavedAs(
  displayName: string,
  format: VaultExportFormat,
  writtenPath: string,
): string | null {
  const saved = fileNameOfPath(writtenPath);
  return saved === vaultExportFilename(displayName, format) ? null : saved;
}

/** How long the export toast stays when it also names files kept with zeros. */
export const VAULT_EXPORT_UNREADABLE_TOAST_MS = 12_000;

/**
 * The toast after a vault export: the name it saved the file under and, when
 * some files could not be read in full, which ones the export holds with
 * zeros. `durationMs` is null for the usual toast length.
 */
export function vaultExportToast(
  target: { displayName: string; format: VaultExportFormat },
  written: VaultExportResult,
  tr: (key: I18nKey, params?: Record<string, string>) => string,
): { message: string; durationMs: number | null } {
  // A file already used the name: core saved this one with a number.
  const savedAs = vaultExportSavedAs(target.displayName, target.format, written.path);
  const saved = savedAs
    ? tr("vault.export.success_numbered", {
        filename: vaultExportFilename(target.displayName, target.format),
        name: target.displayName,
        saved: savedAs,
      })
    : tr("vault.export.success", { name: target.displayName });
  if (written.unreadable.length === 0) return { message: saved, durationMs: null };
  const kept = tr("vault.export.kept_unreadable", {
    count: String(written.unreadable.length),
    names: vaultExportUnreadableNames(written.unreadable),
  });
  return { message: `${saved} ${kept}`, durationMs: VAULT_EXPORT_UNREADABLE_TOAST_MS };
}

export type ExportFilenameSanitizeKind = "unchanged" | "adjusted" | "fallback";

/**
 * How `vaultFolderName` treated `displayName`.
 * `fallback` is the generic `"vault"` stem (empty, `.` / `..`, reserved device).
 */
export function exportFilenameSanitizeKind(displayName: string): ExportFilenameSanitizeKind {
  const trimmed = normalizeStoredName(displayName);
  const base = vaultFolderName(displayName);
  if (base === trimmed) return "unchanged";
  if (base === "vault") return "fallback";
  return "adjusted";
}

export type VaultExportPipelineStatus = VaultPipelineListStatus;

/**
 * Single-vault export (`.zip` of `store/`, `.7z`, or plain-text `.zip`). This
 * vault must be closed: core lists it with no session (none open, closing,
 * in recovery, deleting, creating, or importing), and no open, close,
 * create, import, export, backup, delete, or password, Unlock effort, or Storage
 * change of it runs or waits here. Neither can any vault while the data
 * folder is exported. Other vaults may stay open.
 */
export function vaultCanExport(
  vault: Pick<VaultRow, "id" | "session">,
  pipeline: VaultExportPipelineStatus = {},
): boolean {
  if (pipeline.dataFolderExporting) return false;
  const busy = [
    pipeline.openingVaultIds,
    pipeline.closingVaultIds,
    pipeline.creatingVaultIds,
    pipeline.importingVaultIds,
    pipeline.queuedVaultIds,
    pipeline.exportingVaultIds,
    pipeline.backupJobVaultIds,
    pipeline.passwordChangeVaultIds,
    pipeline.kdfChangeVaultIds,
    pipeline.storageChangeVaultIds,
    pipeline.deletingVaultIds,
  ];
  if (busy.some((ids) => ids?.includes(vault.id))) return false;
  return vault.session === null;
}

/**
 * Whether the row menu lists Export: this vault can start one, or its own
 * export is running and the item opens that export's window again.
 */
export function vaultExportMenuShown(
  vault: Pick<VaultRow, "id" | "session">,
  pipeline: VaultExportPipelineStatus = {},
): boolean {
  if (pipeline.exportingVaultIds?.includes(vault.id)) return true;
  return vaultCanExport(vault, pipeline);
}
