import type {
  VaultGroup,
  VaultGroupCreateInput,
  VaultGroupUpdateInput,
} from "../../domain/vault-groups";

/** Vault groups (`.upriv/vault_groups.toml`) — mock or CORE RPC. */
export interface VaultGroupService {
  /**
   * The groups as they read. What does not read is left out; a file that
   * does not parse is renamed aside and reads as no groups.
   */
  list(): Promise<VaultGroup[]>;

  create(input: VaultGroupCreateInput): Promise<VaultGroup>;

  update(input: VaultGroupUpdateInput): Promise<VaultGroup>;

  delete(id: string): Promise<void>;

  setCollapsed(id: string, collapsed: boolean): Promise<VaultGroup>;

  /** Persist root-level `order` for the listed groups (one round-trip). */
  reorder(orders: { id: string; order: number }[]): Promise<VaultGroup[]>;

  /** Persist a new order of the group's own vaults (a permutation of them). */
  reorderVaults(id: string, vaults: string[]): Promise<VaultGroup>;
}
