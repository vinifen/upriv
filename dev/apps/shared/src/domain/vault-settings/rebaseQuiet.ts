import { vaultEditAllowed } from "../edit-policy/policy";
import type { VaultPipelineListStatus, VaultRow } from "../vault/types";
import type { VaultSettings } from "./types";

/**
 * When gated fields are locked (vault open/opening/closing/creating/queued),
 * keep baseline values so a settings save can still persist `anytime`
 * fields without sending stale dirty from before the lock. The lists are
 * saved as change sets, which leave out a group the gate locks
 * (`vaultListChanges`). The storage value is not among them: a save never
 * changes it.
 */
export function rebaseQuietLockedVaultSettings(
  draft: VaultSettings,
  baseline: VaultSettings,
  row: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): VaultSettings {
  let next = draft;
  if (!vaultEditAllowed("vault.display_name", row, pipeline)) {
    next = {
      ...next,
      vault: { ...next.vault, display_name: baseline.vault.display_name },
    };
  }
  if (!vaultEditAllowed("unlocked_folder", row, pipeline)) {
    next = {
      ...next,
      unlocked_folder: {
        ...next.unlocked_folder,
        when_encrypted: baseline.unlocked_folder.when_encrypted,
      },
    };
  }
  if (!vaultEditAllowed("unlocked_folder.confirm_changes", row, pipeline)) {
    next = {
      ...next,
      unlocked_folder: {
        ...next.unlocked_folder,
        confirm_changes: baseline.unlocked_folder.confirm_changes,
      },
    };
  }
  return next;
}
