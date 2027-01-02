import { useState } from "react";
import {
  normalizeStoredName,
  validateDisplayName,
  type CreateVaultGroupAssignment,
  type VaultGroup,
  type VaultListItem,
} from "../domain";
import { useCloseQuestion } from "./useCloseQuestion";
import { useWindowSave, type WindowSaveOptions } from "./useWindowSave";

export interface VaultGroupDraftOptions extends Omit<WindowSaveOptions, "windowKey"> {
  /** The vault the open window shows, or `null` while it is closed. */
  vault: VaultListItem | null;
  groups: readonly VaultGroup[];
  onCommit: (vaultId: string, assignment: CreateVaultGroupAssignment) => Promise<void> | void;
}

interface Choice {
  vaultId: string;
  /** `null` keeps the group the vault is in; empty is no group. */
  groupId: string | null;
  newName: string;
}

/** The Group screen of a vault's settings: one of the groups, none, or a new one. */
export function useVaultGroupDraft(options: VaultGroupDraftOptions) {
  const { vault, groups, onCommit, onClose, t } = options;
  const vaultId = vault?.id ?? null;
  const [choice, setChoice] = useState<Choice | null>(null);
  if (choice && choice.vaultId !== vaultId) setChoice(null);

  const inGroup = groups.find((group) => vaultId !== null && group.vaults.includes(vaultId));
  const groupId = choice?.groupId ?? inGroup?.id ?? "";
  const newName = choice?.newName ?? "";
  const named = normalizeStoredName(newName);
  const dirty = named.length > 0 || groupId !== (inGroup?.id ?? "");

  const save = useWindowSave({ ...options, windowKey: vaultId });
  const question = useCloseQuestion({ dirty, saving: save.busy, onClose });

  const choose = (groupId: string | null, newName: string) => {
    if (vaultId === null) return;
    question.keepEditing();
    save.clearFailure();
    setChoice({ vaultId, groupId, newName });
  };

  const canSave = dirty && !save.busy && (!named || validateDisplayName(named) === null);
  const submit = () => {
    if (!vault || !canSave) return;
    const assignment: CreateVaultGroupAssignment = named
      ? { kind: "create", displayName: named }
      : groupId
        ? { kind: "existing", groupId }
        : { kind: "none" };
    save.run(
      async () => onCommit(vault.id, assignment),
      t("toast.settings_saved_for", { name: vault.displayName }),
    );
  };

  return {
    groupId,
    newName,
    chooseGroup: (groupId: string) => choose(groupId, ""),
    nameNewGroup: (name: string) => choose(choice?.groupId ?? null, name),
    save,
    question,
    canSave,
    submit,
  };
}
