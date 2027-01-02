import { useState } from "react";
import { normalizeStoredName, validateDisplayName, type VaultGroup } from "../domain";
import { useCloseQuestion } from "./useCloseQuestion";
import { useWindowSave, type WindowSaveOptions } from "./useWindowSave";

/** What Group settings edits. */
export type GroupSettings = Pick<
  VaultGroup,
  "displayName" | "order" | "vaults" | "vaultSort" | "vaultSortDirection" | "hidden"
>;

export interface GroupSettingsDraftOptions extends Omit<WindowSaveOptions, "windowKey"> {
  /** The group the window is open for; it stays set after that group left the list. */
  groupId: string | null;
  group: VaultGroup | null;
  onSave: (groupId: string, settings: GroupSettings) => Promise<void>;
}

function settingsOf(group: VaultGroup): GroupSettings {
  const { displayName, order, vaults, vaultSort, vaultSortDirection, hidden } = group;
  return { displayName, order, vaults, vaultSort, vaultSortDirection, hidden };
}

function sameSettings(a: GroupSettings, b: GroupSettings): boolean {
  return (
    normalizeStoredName(a.displayName) === normalizeStoredName(b.displayName) &&
    a.order === b.order &&
    a.vaultSort === b.vaultSort &&
    a.vaultSortDirection === b.vaultSortDirection &&
    a.hidden === b.hidden &&
    a.vaults.length === b.vaults.length &&
    a.vaults.every((id, index) => id === b.vaults[index])
  );
}

/** Adds an id to a list of chosen ones, or takes it out. */
export function toggleId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((chosen) => chosen !== id) : [...ids, id];
}

/** The Group settings window: a draft of the group as it was when the window opened. */
export function useGroupSettingsDraft(options: GroupSettingsDraftOptions) {
  const { groupId, group, onSave, onClose, t } = options;
  const [opened, setOpened] = useState<{
    id: string;
    saved: GroupSettings;
    draft: GroupSettings;
  } | null>(null);
  if ((group?.id ?? null) !== (opened?.id ?? null)) {
    const saved = group && settingsOf(group);
    setOpened(group && saved && { id: group.id, saved, draft: saved });
  }
  const draft = opened?.draft ?? null;
  const dirty = opened !== null && !sameSettings(opened.draft, opened.saved);

  const save = useWindowSave({ ...options, windowKey: groupId });
  const question = useCloseQuestion({ dirty, saving: save.busy, onClose });

  const patch = (change: Partial<GroupSettings>) => {
    question.keepEditing();
    save.clearFailure();
    setOpened((current) => current && { ...current, draft: { ...current.draft, ...change } });
  };

  const canSave = dirty && !save.busy && validateDisplayName(opened.draft.displayName) === null;
  const submit = () => {
    if (!opened || !canSave) return;
    const displayName = normalizeStoredName(opened.draft.displayName);
    save.run(
      () => onSave(opened.id, { ...opened.draft, displayName }),
      t("toast.group_saved", { name: displayName }),
    );
  };

  return {
    draft,
    patch,
    toggleVault: (vaultId: string) => draft && patch({ vaults: toggleId(draft.vaults, vaultId) }),
    save,
    question,
    canSave,
    submit,
  };
}
