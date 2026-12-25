import type { VaultSettingsConfig } from "../../domain/vault-settings";

/** Last `config.toml` read or saved in the data folder in use, keyed by vault id. */
const remembered = new Map<string, VaultSettingsConfig>();
/** Core's name for this stay in the data folder; `null` for none. */
let dataFolder: string | null = null;

/** Hermes does not provide `structuredClone`. The config is plain JSON. */
function cloneConfig(config: VaultSettingsConfig): VaultSettingsConfig {
  return JSON.parse(JSON.stringify(config)) as VaultSettingsConfig;
}

/**
 * The app settings were read in `activation`: what another data folder's vaults
 * held is dropped.
 */
export function keepVaultSettingsOf(activation: string | null = null): void {
  if (activation === dataFolder) return;
  dataFolder = activation;
  remembered.clear();
}

export function rememberVaultSettings(vaultId: string, config: VaultSettingsConfig): void {
  remembered.set(vaultId, cloneConfig(config));
}

export function peekVaultSettings(vaultId: string): VaultSettingsConfig | undefined {
  return remembered.get(vaultId);
}

export function forgetVaultSettings(vaultId: string): void {
  remembered.delete(vaultId);
}
