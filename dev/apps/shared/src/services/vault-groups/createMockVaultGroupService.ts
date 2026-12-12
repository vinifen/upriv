import { DEFAULT_GROUPED_VAULT_SORT, GROUPED_VAULT_SORT_MODES } from "../../domain/vault-list/sort";
import { normalizeStoredName } from "../../domain/format/storedName";
import {
  normalizeVaultGroup,
  slugIdIsValid,
  type VaultGroup,
  type VaultGroupCreateInput,
  type VaultGroupUpdateInput,
} from "../../domain/vault-groups";
import { VAULT_ERROR_CODES } from "../../domain/vault/errors/codes";
import { RpcError } from "../../domain/core-rpc/errors";
import type { VaultGroupService } from "./VaultGroupService";

function uniqueVaultIds(left: readonly string[], right: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...left, ...right]) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function cloneGroup(group: VaultGroup): VaultGroup {
  return normalizeVaultGroup({ ...group, vaults: [...group.vaults] });
}

function cloneAll(groups: readonly VaultGroup[]): VaultGroup[] {
  return groups.map(cloneGroup);
}

function sameIdSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].map((id) => id.trim()).sort();
  const b = [...right].map((id) => id.trim()).sort();
  return a.every((id, i) => id === b[i]);
}

function assertGroupId(id: string): void {
  if (!slugIdIsValid(id.trim())) {
    throw new RpcError(VAULT_ERROR_CODES.GROUPS_INVALID, `invalid group id: ${id}`);
  }
}

function assertDisplayName(name: string): string {
  const trimmed = normalizeStoredName(name);
  if (!trimmed) {
    throw new RpcError(VAULT_ERROR_CODES.GROUPS_INVALID, "display_name is empty");
  }
  return trimmed;
}

function assertVaultSort(mode: string | undefined): string | undefined {
  if (mode == null) return undefined;
  if (!(GROUPED_VAULT_SORT_MODES as readonly string[]).includes(mode)) {
    throw new RpcError(VAULT_ERROR_CODES.GROUPS_INVALID, `invalid vault_sort: ${mode}`);
  }
  return mode;
}

function assertSortDirection(direction: string | undefined): string | undefined {
  if (direction == null) return undefined;
  if (direction !== "asc" && direction !== "desc") {
    throw new RpcError(
      VAULT_ERROR_CODES.GROUPS_INVALID,
      `invalid vault_sort_direction: ${direction}`,
    );
  }
  return direction;
}

/** The groups as listed: unknown vault ids left out, a vault in the first group that names it. */
function listedGroups(groups: VaultGroup[], known: Set<string>): VaultGroup[] {
  const claimed = new Set<string>();
  return groups.map((group) => {
    const vaults: string[] = [];
    for (const raw of group.vaults) {
      const id = raw.trim();
      if (!id || !known.has(id) || claimed.has(id)) continue;
      claimed.add(id);
      vaults.push(id);
    }
    return cloneGroup({ ...group, vaults });
  });
}

export interface MockVaultGroupServiceOptions {
  getKnownVaultIds: () => Iterable<string>;
  initialGroups?: readonly VaultGroup[];
  /** Persist `[vault].hidden` on members when a group is hidden or unhidden. */
  hideVaults?: (vaultIds: readonly string[]) => void;
  unhideVaults?: (vaultIds: readonly string[]) => void;
  /** Fired when a group flips to hidden (no id/name — same contract as CORE). */
  onGroupHidden?: () => void;
}

export interface MockVaultGroupServiceHandle {
  service: VaultGroupService;
  reset: (groups?: readonly VaultGroup[]) => void;
}

/** In-memory `VaultGroupService` shared by desktop and mobile mocks. */
export function createMockVaultGroupService(
  options: MockVaultGroupServiceOptions,
): MockVaultGroupServiceHandle {
  const seed = cloneAll(options.initialGroups ?? []);
  let groups = cloneAll(seed);

  function findIndex(id: string): number {
    return groups.findIndex((g) => g.id === id);
  }

  function cascadeHideMembers(group: VaultGroup): void {
    if (!group.hidden || group.vaults.length === 0) return;
    options.hideVaults?.(group.vaults);
  }

  function cascadeUnhideMembers(previous: VaultGroup, next: VaultGroup): void {
    if (!previous.hidden || next.hidden || next.vaults.length === 0) return;
    options.unhideVaults?.(next.vaults);
  }

  function assertKnownVaultIds(ids: readonly string[]): void {
    const known = new Set(options.getKnownVaultIds());
    for (const raw of ids) {
      const id = raw.trim();
      if (!id || !known.has(id)) {
        throw new RpcError(VAULT_ERROR_CODES.NOT_FOUND, `vault not found: ${raw}`);
      }
    }
  }

  const service: VaultGroupService = {
    async list(): Promise<VaultGroup[]> {
      return listedGroups(groups, new Set(options.getKnownVaultIds()));
    },

    async create(input: VaultGroupCreateInput): Promise<VaultGroup> {
      assertGroupId(input.id);
      const displayName = assertDisplayName(input.displayName);
      assertVaultSort(input.vaultSort);
      assertSortDirection(input.vaultSortDirection);
      if (findIndex(input.id) >= 0) {
        throw new RpcError(
          VAULT_ERROR_CODES.GROUPS_INVALID,
          `group id already exists: ${input.id}`,
        );
      }
      const maxOrder = groups.reduce((max, g) => Math.max(max, g.order), 0);
      const vaults = [...(input.vaults ?? [])];
      assertKnownVaultIds(vaults);
      if (vaults.length > 0) {
        const vaultSet = new Set(vaults);
        groups = groups.map((g) => ({
          ...g,
          vaults: g.vaults.filter((m) => !vaultSet.has(m)),
        }));
      }
      const group = normalizeVaultGroup({
        id: input.id.trim(),
        displayName,
        order: maxOrder + 1,
        collapsed: false,
        hidden: input.hidden === true,
        vaults,
        vaultSort: input.vaultSort ?? DEFAULT_GROUPED_VAULT_SORT.mode,
        vaultSortDirection: input.vaultSortDirection ?? DEFAULT_GROUPED_VAULT_SORT.direction,
      });
      groups = [...groups, group];
      cascadeHideMembers(group);
      if (group.hidden) options.onGroupHidden?.();
      return cloneGroup(group);
    },

    async update(input: VaultGroupUpdateInput): Promise<VaultGroup> {
      const index = findIndex(input.id);
      if (index < 0) {
        throw new RpcError(VAULT_ERROR_CODES.GROUP_NOT_FOUND, `group not found: ${input.id}`);
      }
      const current = groups[index];
      const nextDisplayName =
        input.displayName !== undefined
          ? assertDisplayName(input.displayName)
          : current.displayName;
      assertVaultSort(input.vaultSort);
      assertSortDirection(input.vaultSortDirection);
      const nextVaults = input.vaults ? [...input.vaults] : [...current.vaults];
      if (input.vaults) {
        assertKnownVaultIds(nextVaults);
        const vaultSet = new Set(nextVaults);
        groups = groups.map((g, i) =>
          i === index ? g : { ...g, vaults: g.vaults.filter((m) => !vaultSet.has(m)) },
        );
      }
      const next = normalizeVaultGroup({
        ...current,
        displayName: nextDisplayName,
        collapsed: input.collapsed ?? current.collapsed,
        hidden: input.hidden ?? current.hidden,
        order: input.order ?? current.order,
        vaults: nextVaults,
        vaultSort: input.vaultSort ?? current.vaultSort,
        vaultSortDirection: input.vaultSortDirection ?? current.vaultSortDirection,
      });
      groups = groups.map((g, i) => (i === index ? next : g));
      if (next.hidden && !current.hidden) {
        options.hideVaults?.(uniqueVaultIds(current.vaults, next.vaults));
        options.onGroupHidden?.();
      } else {
        cascadeHideMembers(next);
      }
      cascadeUnhideMembers(current, next);
      return cloneGroup(next);
    },

    async delete(id: string): Promise<void> {
      const index = findIndex(id);
      if (index < 0) {
        throw new RpcError(VAULT_ERROR_CODES.GROUP_NOT_FOUND, `group not found: ${id}`);
      }
      groups = groups.filter((g) => g.id !== id);
    },

    async setCollapsed(id: string, collapsed: boolean): Promise<VaultGroup> {
      return service.update({ id, collapsed });
    },

    async reorder(orders: { id: string; order: number }[]): Promise<VaultGroup[]> {
      for (const entry of orders) {
        const index = findIndex(entry.id);
        if (index < 0) {
          throw new RpcError(VAULT_ERROR_CODES.GROUP_NOT_FOUND, `group not found: ${entry.id}`);
        }
        groups[index] = { ...groups[index], order: entry.order };
      }
      return groups.map(cloneGroup);
    },

    async reorderVaults(id: string, vaults: string[]): Promise<VaultGroup> {
      const index = findIndex(id);
      if (index < 0) {
        throw new RpcError(VAULT_ERROR_CODES.GROUP_NOT_FOUND, `group not found: ${id}`);
      }
      const current = groups[index].vaults;
      const next = vaults.map((vaultId) => vaultId.trim()).filter((vaultId) => vaultId.length > 0);
      if (!sameIdSet(current, next)) {
        throw new RpcError(
          VAULT_ERROR_CODES.GROUPS_INVALID,
          "reorder vaults must be a permutation of current membership",
        );
      }
      const updated = normalizeVaultGroup({ ...groups[index], vaults: next });
      groups = groups.map((g, i) => (i === index ? updated : g));
      return cloneGroup(updated);
    },
  };

  return {
    service,
    reset(nextGroups?: readonly VaultGroup[]) {
      groups = cloneAll(nextGroups ?? seed);
    },
  };
}
