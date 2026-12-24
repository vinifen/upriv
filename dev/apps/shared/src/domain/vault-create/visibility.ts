import { isHiddenGroup, type VaultGroup } from "../vault-groups";
import type { CreateVaultDraft } from "./types";

/** Whether the new vault shows in the list, and what decides it. */
export interface CreateVaultVisibility {
  hidden: boolean;
  /** The group it joins decides: that group is `hidden` or `shown`. `null`: its own switch does. */
  byGroup: "hidden" | "shown" | null;
}

/**
 * A vault that joins a group takes the group's visibility (core sets it on the
 * join), and a group made in the create wizard always shows. The switch in the draft
 * stays as the person left it, for when the vault leaves the group.
 */
export function createVaultVisibility(
  draft: CreateVaultDraft,
  groups: readonly VaultGroup[],
): CreateVaultVisibility {
  if (draft.groupMode === "create") return { hidden: false, byGroup: "shown" };
  if (draft.groupMode === "existing" && groups.some(({ id }) => id === draft.groupId)) {
    const hidden = isHiddenGroup(groups, draft.groupId);
    return { hidden, byGroup: hidden ? "hidden" : "shown" };
  }
  return { hidden: draft.hidden, byGroup: null };
}
