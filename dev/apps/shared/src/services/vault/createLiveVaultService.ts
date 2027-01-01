import { RpcError } from "../../domain/core-rpc/errors";
import { parseCreateEnding } from "../../domain/vault-create/importBlocked";
import {
  IMPORT_CLOSE_PHASE_POLL_MS,
  waitForClose,
  type VaultCloseState,
} from "../../domain/vault-lifecycle/closePhase";
import type { EndedVault } from "../../domain/vault-lifecycle/endedSessions";
import type { VaultSettings } from "../../domain/vault-settings";
import type { ListsSaved, VaultListChanges } from "../../domain/folder-lists";
import type { ImportedInto, ImportIntoInput } from "./importInto";
import { forgetVaultSettings, rememberVaultSettings } from "./vaultSettingsMemory";
import type {
  CreateVaultInput,
  CreatedVault,
  VaultDeleteInput,
  VaultRenameResult,
  VaultService,
} from "./VaultService";
import type {
  VaultExportRequest,
  VaultExportResult,
  VaultList,
  VaultListItem,
} from "../../domain/vault-list";
import type { VaultDeleteOutcome, VaultRow } from "../../domain/vault";
import type { VaultDiskUsage } from "../../domain/vault-info";

function notImplemented(what: string): never {
  throw new RpcError("not_implemented", `${what} is not implemented`);
}

export interface LiveVaultRpc {
  listVaults: () => Promise<VaultList>;
  endedSessions: () => Promise<EndedVault[]>;
  createVault: (input: CreateVaultInput, job: string) => Promise<VaultListItem>;
  getSettings: (vaultId: string) => Promise<VaultSettings | undefined>;
  /**
   * Regular-file bytes under `store/` and `unclaimed/`. Omitted adapters leave
   * Info on an em dash.
   */
  diskUsage?: (vaultId: string) => Promise<VaultDiskUsage>;
  /** Persist full `vault_settings.toml` via `vault_settings_save` (enforces edit-policy). */
  saveSettings?: (
    vaultId: string,
    settings: VaultSettings,
    lists?: VaultListChanges,
  ) => Promise<ListsSaved>;
  /** Deep rename via `vault_rename` (display name + optional folder migration). */
  rename?: (vaultId: string, displayName: string) => Promise<VaultRenameResult>;
  deleteVault?: (vaultId: string, input: VaultDeleteInput) => Promise<VaultDeleteOutcome>;
  exportVaultToFolder?: (
    vaultId: string,
    request: VaultExportRequest,
    destDir: string,
    job: string,
  ) => Promise<VaultExportResult>;
  exportCapabilities?: () => Promise<{ sevenZip: boolean }>;
  sweepUnfinished?: () => Promise<{
    needsReview: boolean;
    removedVaults: string[];
    unconfirmedBackups: string[];
  }>;
  /** `vault_import_store`: a vault in a `.zip`, a folder, or a backup, copied as it is. */
  importStore?: (input: CreateVaultInput, job: string) => Promise<CreatedVault>;
  import7z?: (input: CreateVaultInput, job: string) => Promise<CreatedVault>;
  importFilesZip?: (input: CreateVaultInput, job: string) => Promise<CreatedVault>;
  /**
   * `leftOut` counts the walk's items it left out, as
   * `input.importPackage.leaveOut` asked, and `unreadable` names the files
   * its copy could not read.
   */
  importOsPath?: (input: CreateVaultInput, job: string) => Promise<CreatedVault>;
  /** `vault_import_into`: what was chosen into a closed vault. */
  importInto?: (vaultId: string, input: ImportIntoInput, job: string) => Promise<ImportedInto>;
  /** The system's file or folder screen, for {@link VaultService.pickImportItems}. */
  pickImportItems?: VaultService["pickImportItems"];
  /** `vault_close_phase`, read while an import into a vault runs, for its close's backup. */
  closePhase?: (vaultId: string) => Promise<VaultCloseState | null>;
}

/** A create from scratch: nothing to leave out, and a stop never keeps it. */
async function whole(made: Promise<VaultListItem>): Promise<CreatedVault> {
  return { vault: await made, ...parseCreateEnding({}) };
}

/** Shared live adapter — desktop daemon and native FFI pass their `rpc*` fns. */
export function createLiveVaultService(rpc: LiveVaultRpc): VaultService {
  const canPersist = typeof rpc.saveSettings === "function";
  const canDelete = typeof rpc.deleteVault === "function";
  const canExport = typeof rpc.exportVaultToFolder === "function";
  const canImportInto =
    typeof rpc.importInto === "function" && typeof rpc.closePhase === "function";
  return {
    canPersistSettings: canPersist,
    canDeleteVault: canDelete,
    canExportVault: canExport,
    canImportInto,

    listVaults: () => rpc.listVaults(),
    endedSessions: () => rpc.endedSessions(),
    async createVault(input, job) {
      if (input.importPackage?.kind === "store") {
        if (!rpc.importStore) notImplemented("Vault copy import");
        return rpc.importStore(input, job);
      }
      if (input.importPackage?.kind === "seven_zip") {
        if (!rpc.import7z) notImplemented("Vault 7z import");
        return rpc.import7z(input, job);
      }
      if (input.importPackage?.kind === "files_zip") {
        if (!rpc.importFilesZip) notImplemented("Files zip import");
        return rpc.importFilesZip(input, job);
      }
      if (input.importPackage?.kind === "os_tree") {
        if (!rpc.importOsPath) notImplemented("File import");
        return rpc.importOsPath(input, job);
      }
      return whole(rpc.createVault(input, job));
    },
    async importInto(vaultId, input, job, events) {
      const { importInto, closePhase } = rpc;
      if (!importInto || !closePhase) notImplemented("Import into a vault");
      return waitForClose(
        importInto(vaultId, input, job),
        () => closePhase(vaultId),
        events,
        IMPORT_CLOSE_PHASE_POLL_MS,
      );
    },
    async pickImportItems(kind, title) {
      if (!rpc.pickImportItems) notImplemented("Import into a vault");
      return rpc.pickImportItems(kind, title);
    },
    async getSettings(vaultId) {
      const settings = await rpc.getSettings(vaultId);
      if (settings) rememberVaultSettings(vaultId, settings);
      return settings;
    },
    diskUsage: (vaultId) => (rpc.diskUsage ? rpc.diskUsage(vaultId) : Promise.resolve(null)),

    async registerSettings(vaultId, settings, lists) {
      if (!rpc.saveSettings) {
        notImplemented("Vault settings save");
      }
      const saved = await rpc.saveSettings(vaultId, settings, lists);
      // The settings window opens on this at once; the window reads the file again for
      // a switch core made meanwhile.
      rememberVaultSettings(vaultId, settings);
      return saved;
    },

    async rename(vaultId, displayName) {
      if (!rpc.rename) {
        notImplemented("Vault rename");
      }
      const result = await rpc.rename(vaultId, displayName);
      if (result.idChanged) forgetVaultSettings(vaultId);
      return result;
    },

    async deleteVault(vaultId, input) {
      if (!rpc.deleteVault) {
        notImplemented("Vault delete");
      }
      const outcome = await rpc.deleteVault(vaultId, input);
      forgetVaultSettings(vaultId);
      return outcome;
    },

    async exportToFolder(
      vault: VaultRow,
      request: VaultExportRequest,
      destDir: string,
      job: string,
    ) {
      if (!rpc.exportVaultToFolder) {
        notImplemented("Vault export");
      }
      return rpc.exportVaultToFolder(vault.id, request, destDir, job);
    },

    async exportCapabilities() {
      if (!rpc.exportCapabilities) {
        return { sevenZip: false };
      }
      return rpc.exportCapabilities();
    },

    sweepUnfinished: () =>
      rpc.sweepUnfinished
        ? rpc.sweepUnfinished()
        : Promise.resolve({ needsReview: false, removedVaults: [], unconfirmedBackups: [] }),
  };
}
