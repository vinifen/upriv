import type { GroupedVaultSortMode, VaultListSortDirection } from "../vault-list/sort";

/** One group in `.upriv/vault_groups.toml` (`[[group]]`). */
export interface VaultGroup {
  id: string;
  displayName: string;
  /** Root list position key when global sort mode is `order`. */
  order: number;
  collapsed: boolean;
  /** When true the group row is omitted unless show-hidden is on. */
  hidden: boolean;
  /** Vault ids in manual in-group order (used when vaultSort is `order`). */
  vaults: string[];
  /** How vaults inside this group are ordered (independent of global list sort). */
  vaultSort: GroupedVaultSortMode;
  vaultSortDirection: VaultListSortDirection;
}

export interface VaultGroupCreateInput {
  id: string;
  displayName: string;
  vaults?: string[];
  vaultSort?: GroupedVaultSortMode;
  vaultSortDirection?: VaultListSortDirection;
  hidden?: boolean;
}

export interface VaultGroupUpdateInput {
  id: string;
  displayName?: string;
  collapsed?: boolean;
  order?: number;
  vaults?: string[];
  vaultSort?: GroupedVaultSortMode;
  vaultSortDirection?: VaultListSortDirection;
  hidden?: boolean;
}
