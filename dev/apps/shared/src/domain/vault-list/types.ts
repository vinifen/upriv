import type { VaultRow, VaultSession } from "../vault";
import type { KdfCost } from "../vault-settings/kdf";

/** Vault row enriched for list UI (`vault_list` DTO + locale formatting). */
export interface VaultListItem extends VaultRow {
  /** When it was last open (ISO-8601): its unlock while it is open, its last lock otherwise. */
  lastAccessedAt: string;
  /** The unlock effort, from `store/header/vault.header` when readable without the password. */
  kdf?: KdfCost;
  /**
   * Set after an idle lock in this session. Cleared when the vault is opened
   * or locked by hand. Not part of `vault_list`.
   */
  autoClosed?: boolean;
}

/**
 * What one open, close, or recovery step changes on its row, so the row
 * matches what the next `vault_list` reports without asking for it.
 */
export type VaultRuntimePatch = { session: VaultSession | null } & Partial<
  Pick<
    VaultListItem,
    "lastAccessedAt" | "autoClosed" | "plainLeftover" | "importUnfinished" | "uncleanClose"
  >
>;
