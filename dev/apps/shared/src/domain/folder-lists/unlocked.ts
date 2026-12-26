import { isPhoneSystem } from "../device";
import type { HereDevice } from "./edits";
import { orderHere } from "./order";
import {
  APP_UNLOCKED_LIST,
  VAULT_UNLOCKED_LIST,
  type AppUnlockedFolders,
  type VaultUnlockedFolder,
} from "./types";

/**
 * Whether an encrypted vault gets an unlocked folder (core
 * `encrypted_folder_on`). `vault` is `null` for a vault that follows the app.
 */
export function encryptedFolderOn(
  app: AppUnlockedFolders,
  vault: VaultUnlockedFolder | null,
): boolean {
  const encrypted = vault?.when_encrypted ?? "inherit";
  return encrypted === "on" || (encrypted === "inherit" && app.when_encrypted);
}

/**
 * On this device an encrypted vault should get an unlocked folder, and no
 * list names one: its own holds only the app's, which is empty, so the vault
 * opens in Upriv only (core answers `unset`). `vault` is `null` for a vault
 * that follows the app. Never on a phone, which mounts no encrypted vault's
 * folder.
 */
export function encryptedFolderUnchosen(
  app: AppUnlockedFolders,
  vault: VaultUnlockedFolder | null,
  here: HereDevice | null,
): boolean {
  if (!here || isPhoneSystem(here.system) || !encryptedFolderOn(app, vault)) return false;
  const own = vault ? orderHere(vault.devices, here.id, VAULT_UNLOCKED_LIST) : ["inherit"];
  return (
    own.every((choice) => choice === "inherit") &&
    orderHere(app.devices, here.id, APP_UNLOCKED_LIST).length === 0
  );
}
