import type { VaultSettings } from "../../domain/vault-settings";

/** Last `vault_settings.toml` read or saved in the data folder in use, keyed by vault id. */
const remembered = new Map<string, VaultSettings>();
/** Core's name for this stay in the data folder; `null` for none. */
let dataFolder: string | null = null;

/** Hermes does not provide `structuredClone`. The settings are plain JSON. */
function cloneSettings(settings: VaultSettings): VaultSettings {
  return JSON.parse(JSON.stringify(settings)) as VaultSettings;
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

export function rememberVaultSettings(vaultId: string, settings: VaultSettings): void {
  remembered.set(vaultId, cloneSettings(settings));
}

export function peekVaultSettings(vaultId: string): VaultSettings | undefined {
  return remembered.get(vaultId);
}

export function forgetVaultSettings(vaultId: string): void {
  remembered.delete(vaultId);
}
