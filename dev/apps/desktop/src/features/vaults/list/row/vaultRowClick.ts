import type { VaultListItem, VaultRowClick, VaultSettingsAreaId } from "@upriv/shared";

export interface VaultRowClickHandlers {
  onOpenFileManager: (vault: VaultListItem) => void;
  onUnlockVault: (vault: VaultListItem) => void;
  onOpenSettings: (vaultId: string, area: VaultSettingsAreaId) => void;
  onExportVault: (vault: VaultListItem) => void;
  onOpenDataFolder: () => void;
  onOpenImportInto: (vaultId: string) => void;
  onOpenBackups: (vaultId: string) => void;
  onOpenDelete: (vaultId: string) => void;
  /** Runs Unlock through the row's role-change guard without arming. */
  pressUnlock: (action: () => void) => void;
}

/** Runs the action a click on a vault row or block card maps to (`vaultRowClick`). */
export function runVaultRowClick(
  click: Exclude<VaultRowClick, null>,
  vault: VaultListItem,
  handlers: VaultRowClickHandlers,
): void {
  switch (click) {
    case "file_manager":
      handlers.onOpenFileManager(vault);
      return;
    case "unlock":
      handlers.pressUnlock(() => handlers.onUnlockVault(vault));
      return;
    case "resume_unlock":
      handlers.onUnlockVault(vault);
      return;
    case "settings_password":
      handlers.onOpenSettings(vault.id, "password");
      return;
    case "settings_kdf":
      handlers.onOpenSettings(vault.id, "kdf");
      return;
    case "settings_storage":
      handlers.onOpenSettings(vault.id, "storage");
      return;
    case "export":
      handlers.onExportVault(vault);
      return;
    case "data_folder":
      handlers.onOpenDataFolder();
      return;
    case "import_into":
      handlers.onOpenImportInto(vault.id);
      return;
    case "backups":
      handlers.onOpenBackups(vault.id);
      return;
    case "delete":
      handlers.onOpenDelete(vault.id);
      return;
  }
}
