/**
 * Product edit policy: what may change while a vault or the data folder is busy.
 *
 * Contract: `./edit-policy.json` (bundled at runtime; Rust parity-tests the quiet list).
 * UI locks + `vault_settings_save` backstop share this table.
 */

import {
  isVaultDisplayStatusQuiet,
  listHasVaultBlockingDataFolderChange,
  listHasLiveVaultSession,
  resolveVaultDisplayStatus,
  resolveVaultListStatus,
  type VaultDisplayStatus,
  type VaultPipelineListStatus,
  type VaultRow,
} from "../vault/types";
import type { I18nKey } from "../../i18n/catalog";
import contract from "./edit-policy.json";

export type EditGate =
  | "anytime"
  | "vault_quiet"
  | "vault_open"
  | "vault_closed"
  | "vault_closed_or_recovery"
  /**
   * Closed or in recovery, as a delete of the vault needs, or deleting its
   * backups already: another delete of its backups may join the queue.
   */
  | "vault_closed_recovery_or_deleting_backups"
  | "root_idle"
  | "no_open_session";

export type VaultEditTarget = keyof typeof contract.vault;
export type AppEditTarget = keyof typeof contract.app;

/** Hybrid product policy — see AGENT.md. Sourced from edit-policy.json. */
export const VAULT_EDIT_POLICY = contract.vault as Record<VaultEditTarget, EditGate>;

export const APP_EDIT_POLICY = contract.app as Record<AppEditTarget, EditGate>;

/** Locked-field hint keys (missing target → no dedicated hint). */
export const VAULT_EDIT_LOCKED_I18N = contract.lockedI18n as Partial<
  Record<VaultEditTarget, I18nKey>
>;

/** Targets core refuses (`plain_leftover`) until a leftover plaintext folder is removed. */
const PLAIN_LEFTOVER_LOCKED: ReadonlySet<string> = new Set(contract.plainLeftoverLocked);
/**
 * Targets core refuses (`vault_settings_busy`) while a backup export or a move
 * works on the vault's backups.
 */
const BACKUP_COPY_LOCKED: ReadonlySet<string> = new Set(contract.backupCopyLocked);

/**
 * Work beside the vault's status that holds some of its fields: a leftover
 * plaintext folder (`plainLeftoverLocked`) and an export or a move of its
 * backups (`backupCopyLocked`).
 */
export interface VaultEditHold {
  plainLeftover?: boolean;
  backupCopy?: boolean;
}

export function vaultEditHold(
  row: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): VaultEditHold {
  return {
    plainLeftover: row.plainLeftover === true,
    backupCopy: pipeline.backupCopyVaultIds?.includes(row.id) === true,
  };
}

/** The copy of the hold that locks `target`, if one does. */
function heldLockedI18nKey(target: string, hold: VaultEditHold): I18nKey | undefined {
  if (hold.plainLeftover && PLAIN_LEFTOVER_LOCKED.has(target)) {
    return contract.plainLeftoverLockedI18n as I18nKey;
  }
  if (hold.backupCopy && BACKUP_COPY_LOCKED.has(target)) {
    return contract.backupCopyLockedI18n as I18nKey;
  }
  return undefined;
}

export type EditContext = {
  vaultStatus?: VaultDisplayStatus;
  vaults?: readonly VaultRow[];
  pipeline?: VaultPipelineListStatus;
};

export function editGateAllows(gate: EditGate, ctx: EditContext): boolean {
  switch (gate) {
    case "anytime":
      return true;
    case "vault_quiet": {
      const status = ctx.vaultStatus;
      if (status == null) return false;
      return isVaultDisplayStatusQuiet(status);
    }
    case "vault_open": {
      const status = ctx.vaultStatus;
      if (status == null) return false;
      return status === "open";
    }
    case "vault_closed": {
      const status = ctx.vaultStatus;
      if (status == null) return false;
      return status === "closed";
    }
    case "vault_closed_or_recovery": {
      const status = ctx.vaultStatus;
      if (status == null) return false;
      return status === "closed" || status === "recovery";
    }
    case "vault_closed_recovery_or_deleting_backups": {
      const status = ctx.vaultStatus;
      if (status == null) return false;
      return status === "closed" || status === "recovery" || status === "deleting_backups";
    }
    case "root_idle":
      // An export copies the whole data folder, even one with no vaults.
      if (ctx.pipeline?.dataFolderExporting) return false;
      return !listHasVaultBlockingDataFolderChange(ctx.vaults ?? [], ctx.pipeline);
    case "no_open_session":
      return !listHasLiveVaultSession(ctx.vaults ?? [], ctx.pipeline);
  }
}

export function vaultEditAllowed(
  target: VaultEditTarget,
  row: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if (heldLockedI18nKey(target, vaultEditHold(row, pipeline))) return false;
  const gate = VAULT_EDIT_POLICY[target];
  let vaultStatus = resolveVaultListStatus(row, pipeline);
  if (vaultStatus === "queued" && resolveVaultDisplayStatus(row) === "open") {
    vaultStatus = "closing";
  }
  return editGateAllows(gate, {
    vaultStatus,
    vaults: [row],
    pipeline,
  });
}

export function appEditAllowed(
  target: AppEditTarget,
  vaults: readonly VaultRow[],
  pipeline: VaultPipelineListStatus = {},
): boolean {
  const gate = APP_EDIT_POLICY[target];
  return editGateAllows(gate, { vaults, pipeline });
}

/** i18n key when `vaultEditAllowed` is false; undefined if no dedicated copy. */
export function vaultEditLockedI18nKey(
  target: VaultEditTarget,
  hold: VaultEditHold = {},
): I18nKey | undefined {
  return heldLockedI18nKey(target, hold) ?? VAULT_EDIT_LOCKED_I18N[target];
}

/** Locked hint for UI-facing targets that always have `lockedI18n` in the contract. */
export function requireVaultEditLockedI18nKey(
  target: VaultEditTarget,
  hold: VaultEditHold = {},
): I18nKey {
  const key = vaultEditLockedI18nKey(target, hold);
  if (!key) {
    throw new Error(`edit-policy lockedI18n missing for ${target}`);
  }
  return key;
}
