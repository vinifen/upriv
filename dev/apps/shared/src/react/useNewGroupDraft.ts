import { useEffect, useState } from "react";
import { normalizeStoredName, validateDisplayName, type VaultGroup } from "../domain";
import { useCloseQuestion } from "./useCloseQuestion";
import { toggleId } from "./useGroupSettingsDraft";
import { useWindowSave, type WindowSaveOptions } from "./useWindowSave";

/** What New group asks for. */
export type NewGroup = Pick<VaultGroup, "displayName" | "vaults" | "hidden">;

export interface NewGroupDraftOptions extends Omit<WindowSaveOptions, "windowKey"> {
  open: boolean;
  onCreate: (group: NewGroup) => Promise<void>;
  /** The open window holds something to lose. */
  onDirtyChange?: (dirty: boolean) => void;
}

const EMPTY: NewGroup = { displayName: "", vaults: [], hidden: false };

/** The New group window. */
export function useNewGroupDraft(options: NewGroupDraftOptions) {
  const { open, onCreate, onClose, onDirtyChange, t } = options;
  const [draft, setDraft] = useState(EMPTY);
  if (!open && draft !== EMPTY) setDraft(EMPTY);
  const displayName = normalizeStoredName(draft.displayName);
  const dirty = displayName.length > 0 || draft.vaults.length > 0 || draft.hidden;

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const save = useWindowSave({ ...options, windowKey: open ? "new" : null });
  const question = useCloseQuestion({ dirty, saving: save.busy, onClose });

  const patch = (change: Partial<NewGroup>) => {
    question.keepEditing();
    save.clearFailure();
    setDraft((current) => ({ ...current, ...change }));
  };

  const canSave = !save.busy && validateDisplayName(displayName) === null;
  const submit = () => {
    if (!canSave) return;
    save.run(
      () => onCreate({ ...draft, displayName }),
      t("toast.group_created", { name: displayName }),
    );
  };

  return {
    draft,
    patch,
    toggleVault: (vaultId: string) => patch({ vaults: toggleId(draft.vaults, vaultId) }),
    save,
    question,
    canSave,
    submit,
  };
}
