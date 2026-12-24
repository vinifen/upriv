import { NO_VAULT_GROUPS, type VaultGroup } from "../vault-groups";
import { kdfCostFromChoice, normalizeVaultSettingsConfig } from "../vault-settings";
import { normalizeStoredName } from "../format/storedName";
import { displayNameToVaultId } from "../vault/displayName";
import { createVaultMakesNewStore } from "./importKind";
import type { CreateVaultDraft, CreateVaultGroupAssignment, CreateVaultResult } from "./types";
import { createVaultVisibility } from "./visibility";

export function resolveCreateVaultGroupAssignment(
  draft: CreateVaultDraft,
): CreateVaultGroupAssignment {
  if (draft.groupMode === "create") {
    return { kind: "create", displayName: normalizeStoredName(draft.groupName) };
  }
  if (draft.groupMode === "existing" && draft.groupId.trim()) {
    return { kind: "existing", groupId: draft.groupId.trim() };
  }
  return { kind: "none" };
}

export function buildCreateVaultResult(
  draft: CreateVaultDraft,
  existingIds: readonly string[],
  groups: readonly VaultGroup[] = NO_VAULT_GROUPS,
): CreateVaultResult {
  const vaultId = displayNameToVaultId(draft.displayName, existingIds);
  const displayName = normalizeStoredName(draft.displayName);

  const settings = normalizeVaultSettingsConfig({
    vault: {
      id: vaultId,
      display_name: displayName,
      order: draft.order,
      hidden: createVaultVisibility(draft, groups).hidden,
    },
    storage: { ...draft.storage },
    unlocked_folder: { ...draft.unlocked_folder },
    backup: { ...draft.backup },
    security: { ...draft.security },
    auto_close: { ...draft.auto_close },
    clipboard: { ...draft.clipboard },
    file_manager: { ...draft.file_manager },
    seven_zip: { ...draft.seven_zip },
  });

  return {
    vaultId,
    displayName,
    order: draft.order,
    storageMode: settings.storage.mode,
    settings,
    kdf: createVaultMakesNewStore(draft) ? kdfCostFromChoice(draft.kdf) : undefined,
    groupAssignment: resolveCreateVaultGroupAssignment(draft),
    source: draft.source ?? "scratch",
    importKind: draft.importKind,
    importShape: draft.importShape,
    importExtract: draft.importExtract,
    importVaultOnly: draft.importVaultOnly,
    importKeepWorkspace: draft.importKeepWorkspace,
    importKeepBackups: draft.importKeepBackups,
    importBackupCount: draft.importBackupCount,
    importLayout: draft.importLayout,
    importRejected: draft.importRejected,
    importFilePath: draft.importFilePath,
    importFileName: draft.importFileName,
  };
}
