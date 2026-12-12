import { RpcError } from "../core-rpc/errors";
import { normalizeVaultGroup } from "./normalize";
import type { VaultGroup } from "./types";

const INVALID_RESPONSE = "invalid_response";

/** Parse one `vault_group_*` wire object. Shared by desktop and mobile RPC. */
export function parseVaultGroupWire(raw: unknown): VaultGroup {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(INVALID_RESPONSE, "vault group: expected object", raw);
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string") {
    throw new RpcError(INVALID_RESPONSE, "vault group: missing id", raw);
  }
  const group = normalizeVaultGroup({
    id: r.id,
    displayName: typeof r.displayName === "string" ? r.displayName : r.id,
    order: typeof r.order === "number" ? r.order : 0,
    collapsed: r.collapsed === true,
    vaults: r.vaults,
    vaultSort: r.vaultSort,
    vaultSortDirection: r.vaultSortDirection,
    hidden: r.hidden,
  });
  if (!group.id) {
    throw new RpcError(INVALID_RESPONSE, "vault group: empty id", raw);
  }
  return group;
}

/** Parse `vault_group_list`: the groups. */
export function parseVaultGroupList(raw: unknown): VaultGroup[] {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(INVALID_RESPONSE, "vault_group_list: expected object", raw);
  }
  const r = raw as Record<string, unknown>;
  return Array.isArray(r.groups) ? r.groups.map(parseVaultGroupWire) : [];
}
