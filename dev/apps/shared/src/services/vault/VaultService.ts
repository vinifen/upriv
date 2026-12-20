import type { KdfCost } from "../../domain/vault-settings/kdf";
import type { VaultExportRequest, VaultExportResult, VaultListItem } from "../../domain/vault-list";
import type { VaultSettingsConfig } from "../../domain/vault-settings";
import type { ListsSaved, VaultListChanges } from "../../domain/folder-lists";
import type { VaultDeleteOutcome, VaultDeleteRequest, VaultRow } from "../../domain/vault";
import type { ImportEnding } from "../../domain/vault-create/importBlocked";
import type { VaultWelcomeFiles } from "../../domain/vault-create/welcomeReadme";
import type { VaultDiskUsage } from "../../domain/vault-info";
import type { ClosePhaseEvents } from "../../domain/vault-lifecycle/closePhase";
import type { ImportedInto, ImportIntoInput } from "./importInto";

export type VaultImportPackageKind = "store_zip" | "seven_zip" | "files_zip" | "os_tree";

/**
 * Store zip, logical `.7z`, or a zip of ordinary files.
 * Prefer `archivePath` so large files skip NDJSON.
 */
export interface VaultImportPackage {
  kind: VaultImportPackageKind;
  archivePath?: string;
  contentB64?: string;
  archivePassword?: string;
  /** A `.7z` or `.zip` of files: keep the file manager layout it carries. */
  keepWorkspace?: boolean;
  /** A store `.zip`: the backups it carries join the new vault's backups. */
  keepBackups?: boolean;
  /**
   * A file or folder (`os_tree`): import without the items that cannot be
   * imported, as the person chose after the import named them.
   */
  leaveOut?: boolean;
}

/**
 * A vault a create made, and how its import ended: the items it left out
 * (`leaveOut` only), and whether the person stopped it. `vault` is null when
 * that stop removed the vault because no file got in.
 */
export interface CreatedVault extends ImportEnding {
  vault: VaultListItem | null;
}

export interface CreateVaultInput {
  password: string;
  /**
   * The unlock effort a new store is sealed with. A store `.zip` or a backup
   * keeps the one its header holds and sends none.
   */
  kdf?: KdfCost;
  settings: VaultSettingsConfig;
  importPackage?: VaultImportPackage;
  /**
   * Welcome `README.md` + layout (`buildVaultWelcomeFiles`). Scratch and
   * ordinary-file imports; core skips it when the root already has a README
   * or the import keeps a layout.
   * A store `.zip` / backup import never sends it.
   */
  welcome?: VaultWelcomeFiles;
}

/** A delete of a vault (`vault_delete`): what its window asked, run as a job. */
export interface VaultDeleteInput extends VaultDeleteRequest {
  /** Delete now from the start: what is not overwritten yet goes with no overwrite. */
  now: boolean;
  /** The job the delete runs as (`newJobId`). */
  job: string;
}

/** Result of `vault_rename` (display name + optional folder id migration). */
export interface VaultRenameResult {
  id: string;
  previousId: string;
  displayName: string;
  idChanged: boolean;
}

/** Vault list and per-vault config access (native or desktop RPC, or in-memory mock). */
export interface VaultService {
  /** Live when `vault_config_save` is wired (desktop/native). */
  readonly canPersistSettings: boolean;
  /** Live when `vault_delete` is wired. */
  readonly canDeleteVault: boolean;
  /** Live when `vault_export` is wired. */
  readonly canExportVault: boolean;
  /** Live when `vault_import_into` and `vault_close_phase` are wired. */
  readonly canImportInto: boolean;

  /** All vault rows for the list screen. */
  listVaults(): Promise<VaultListItem[]>;

  /**
   * Ids no row holds that a new vault may not take: the names in
   * `upriv-backups/` beside `.upriv`, as the last `listVaults` answered.
   */
  takenIds(): readonly string[];

  /**
   * Scratch create: writes `config.toml` + seeded `store/` (password is not stored).
   * `input.importPackage` routes to an import instead. `input.welcome` adds
   * `README.md` and the layout that opens it. Runs as the job `job`. A stop
   * of an import that fills the vault (files, a folder, a `.7z`, a `.zip` of
   * files) resolves with `stopped`. `unreadable` names the files the copy had
   * already failed to read. When no file got in, the vault is removed and the
   * answer has `removed`. A stop before the vault exists, and a quit's, reject
   * with `job_stopped`.
   */
  createVault(input: CreateVaultInput, job: string): Promise<CreatedVault>;

  /**
   * Import `input.source` into the closed vault `vaultId` as the job `job`
   * (`vault_import_into`). The walk runs before any unlock: items that cannot
   * be imported reject with `import_blocked` unless `input.leaveOut`, and a
   * drive without room for the rest with `import_space_short`. The chosen
   * item lands in the vault's top folder under its own name or the next free
   * one, and the vault is sealed and closed, with a backup when `input.backup`
   * asks; `events.onBackup` reports how far that zip got. A stop keeps what
   * got in and resolves with `stopped`; `unreadable` names the files the copy
   * had already failed to read. A stop before the unlock rejects with
   * `job_stopped`, and so does a quit's. A failure once the vault is
   * unlocked seals what got in and closes it too, then rejects with its error.
   */
  importInto(
    vaultId: string,
    input: ImportIntoInput,
    job: string,
    events: ClosePhaseEvents,
  ): Promise<ImportedInto>;

  /** Load `vaults/<id>/config.toml` equivalent. */
  getSettings(vaultId: string): Promise<VaultSettingsConfig | undefined>;

  /**
   * On-disk size of regular files in `store/` and `unclaimed/`. Metadata only.
   * `null` when the live adapter does not measure it.
   */
  diskUsage(vaultId: string): Promise<VaultDiskUsage | null>;

  /**
   * Persist settings (`vault_config_save` — enforces edit-policy on quiet
   * targets). Its lists are not read: `lists` carries what changed in them.
   */
  registerSettings(
    vaultId: string,
    config: VaultSettingsConfig,
    lists?: VaultListChanges,
  ): Promise<ListsSaved>;

  /**
   * Deep rename via `vault_rename` — updates display name; migrates folder/`[vault].id`
   * when the slug changes. Vault must be closed.
   */
  rename(vaultId: string, displayName: string): Promise<VaultRenameResult>;

  /**
   * Delete the vault as the job `input.job` (`vault_delete`), with
   * `input.mode`: its files and every backup in the data folder, then its
   * folder, `config.toml` last. With `outsideBackups`, what it wrote to its
   * folders outside the data folder goes too. `now` removes what is not
   * overwritten yet with no overwrite; `JobService.hurry` asks the same of
   * one running. A delete that did not finish goes on with the choice it
   * began with. A quit stops it where it is (`job_stopped`), and the row
   * stays `deleting`.
   */
  deleteVault(vaultId: string, input: VaultDeleteInput): Promise<VaultDeleteOutcome>;

  /**
   * Write `{display_name}-upriv.zip`, `{display_name}-sevenzip.7z`, or
   * `{display_name}-plain-text.zip` into the folder `destDir` in core, as the
   * job `job`. `-upriv.zip` = envelope of `store/` (no zip password). `.7z` =
   * logical stream (never `.enc` blobs). `-plain-text.zip` = the readable
   * files, not encrypted. When that name is already in the folder the
   * file gets the next free number (`{display_name}-upriv_2.zip`, see
   * `vaultExportToast`); nothing is replaced.
   * Every file goes in; the result names the ones kept with zeros where their
   * data was missing or damaged. Rejects with `job_stopped` after
   * `JobService.stop`.
   */
  exportToFolder(
    vault: VaultRow,
    request: VaultExportRequest,
    destDir: string,
    job: string,
  ): Promise<VaultExportResult>;

  /** Whether portable `.7z` export can run in RAM (always on when core is linked). Zip of `store/` is always available. */
  exportCapabilities(): Promise<{ sevenZip: boolean }>;

  /**
   * Clear what a crash left from a job: delete the vaults whose create or
   * store copy never finished and remove verified partial exports.
   * Unverifiable files need manual review and stay untouched.
   * Answers the ids of the vaults it deleted; core logs the outcome. A vault
   * whose import was cut off is not one: it stays, in recovery.
   */
  sweepUnfinished(): Promise<{
    needsReview: boolean;
    removedVaults: string[];
    unconfirmedBackups: string[];
  }>;
}
