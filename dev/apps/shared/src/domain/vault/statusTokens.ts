import type { I18nKey } from "../../i18n/catalog";
import type { VaultDeleteHold, VaultDisplayStatus, VaultPipelineListStatus } from "../vault/types";

const tones = {
  open: "open",
  closed: "closed",
  recovery: "recovery",
  recovering: "recovering",
  closing: "lifecycle",
  opening: "lifecycle",
  creating: "intake",
  importing: "intake",
  queued: "waiting",
  exporting: "outbound",
  backing_up: "outbound",
  changing_password: "keys",
  changing_kdf: "keys",
  changing_storage: "keys",
  deleting: "erase",
  deleting_backups: "erase",
} as const satisfies Record<VaultDisplayStatus, string>;

export type VaultStatusTone = (typeof tones)[VaultDisplayStatus];

export function vaultStatusTone(
  status: VaultDisplayStatus,
  id: string,
  pipeline: VaultPipelineListStatus,
  row: VaultStatusRowFlags,
): VaultStatusTone {
  const work = pipeline.rowWork?.get(id);
  if (work?.startedAt === null) return "waiting";
  if (status === "deleting" && row.deleteUnfinished && !pipeline.deletingVaultIds?.includes(id))
    return "recovery";
  if (pipeline.rotatingVaultIds?.includes(id) || pipeline.erasingVaultIds?.includes(id))
    return "erase";
  if (pipeline.backingUpVaultIds?.includes(id)) return "outbound";
  return tones[status];
}

export function vaultToneRuns(tone: VaultStatusTone) {
  return tone !== "closed" && tone !== "open" && tone !== "recovery";
}

/** i18n keys for status labels — maps display status → catalog key. */
const vaultStatusI18nKey = {
  open: "vault.status.unlocked",
  closed: "vault.status.locked",
  recovery: "vault.status.recovery",
  recovering: "vault.status.recovering",
  closing: "vault.status.locking",
  opening: "vault.status.unlocking",
  creating: "vault.status.creating",
  importing: "vault.status.importing",
  queued: "vault.status.queued",
  exporting: "vault.status.exporting",
  backing_up: "vault.status.backing_up",
  changing_password: "vault.status.changing_password",
  changing_kdf: "vault.status.changing_kdf",
  changing_storage: "vault.status.changing_storage",
  deleting: "vault.status.deleting",
  deleting_backups: "vault.status.deleting_backups",
} as const satisfies Record<VaultDisplayStatus, string>;

/** Why Delete waits (`vaultDeleteHold`): the Delete vault window's line and its toast. */
export const VAULT_DELETE_HOLD_I18N_KEY = {
  busy: "modal.delete_vault.hold.busy",
  backup_copy: "modal.delete_vault.hold.backup_copy",
} as const satisfies Record<VaultDeleteHold, I18nKey>;

/** What the row itself says beside its status. */
export interface VaultStatusRowFlags {
  autoClosed?: boolean;
  deleteUnfinished?: boolean;
  importUnfinished?: boolean;
}

/**
 * Row / badge / Info label. A closing vault in its erase or backup phase says
 * so, a delete that is not running says it did not finish, and a vault in
 * recovery because its import was cut off says that.
 */
export function vaultStatusLabelKey(
  status: VaultDisplayStatus,
  vaultId: string,
  pipeline: VaultPipelineListStatus = {},
  row: VaultStatusRowFlags = {},
): I18nKey {
  const work = pipeline.rowWork?.get(vaultId);
  if (work?.stop === "stopping") return "vault.status.stopping";
  // A job waiting for its lane has not started: it says so, and counts nothing.
  if (work && work.startedAt === null) return "vault.status.queued";
  if (pipeline.rotatingVaultIds?.includes(vaultId)) return "vault.status.deleting_backups";
  if (status === "closing" && pipeline.erasingVaultIds?.includes(vaultId)) {
    return "vault.status.erasing";
  }
  if (status === "closing" && pipeline.backingUpVaultIds?.includes(vaultId)) {
    return "vault.status.backing_up";
  }
  if (status === "closed" && row.autoClosed === true) return "vault.status.auto_locked";
  if (status === "recovery" && row.importUnfinished === true) {
    return "vault.status.import_unfinished";
  }
  if (
    status === "deleting" &&
    row.deleteUnfinished === true &&
    !pipeline.deletingVaultIds?.includes(vaultId)
  ) {
    return "vault.status.delete_unfinished";
  }
  return vaultStatusI18nKey[status];
}
