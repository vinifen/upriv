import { DEFAULT_KDF_COST, type KdfCost } from "../../domain/vault-settings/kdf";

/** Mock `store/header/vault.header` unlock effort — not persisted in `vault_settings.toml`. */
const RUNTIME_COSTS = new Map<string, KdfCost>();

/** Seeded vaults off the default effort; every other one has the default. */
const SEEDED_COSTS: Record<string, KdfCost> = {
  "cold-storage": { memoryMib: 1024, passes: 4 },
};

/** Always an effort — every vault header has one (the default when unseeded). */
export function getMockVaultKdfCost(vaultId: string): KdfCost {
  return RUNTIME_COSTS.get(vaultId) ?? SEEDED_COSTS[vaultId] ?? DEFAULT_KDF_COST;
}

export function setMockVaultKdfCost(vaultId: string, cost: KdfCost): void {
  RUNTIME_COSTS.set(vaultId, cost);
}

export function clearMockVaultKdfCost(vaultId: string): void {
  RUNTIME_COSTS.delete(vaultId);
}
