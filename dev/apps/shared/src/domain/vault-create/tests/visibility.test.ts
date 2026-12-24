import { describe, expect, it } from "vitest";
import { buildCreateVaultResult, createVaultVisibility, type CreateVaultDraft } from "..";
import type { VaultGroup } from "../../vault-groups";
import { createVaultDraftFixture } from "./fixtures";

const GROUPS = [
  { id: "work", displayName: "Work", hidden: false },
  { id: "secret", displayName: "Secret", hidden: true },
] as VaultGroup[];

const draft = (overrides: Partial<CreateVaultDraft>) => createVaultDraftFixture([], overrides);

describe("createVaultVisibility", () => {
  it("follows the vault's own switch outside a group", () => {
    expect(createVaultVisibility(draft({}), GROUPS)).toEqual({ hidden: false, byGroup: null });
    expect(createVaultVisibility(draft({ hidden: true }), GROUPS)).toEqual({
      hidden: true,
      byGroup: null,
    });
  });

  it("takes the visibility of the group it joins", () => {
    expect(
      createVaultVisibility(draft({ groupMode: "existing", groupId: "secret" }), GROUPS),
    ).toEqual({ hidden: true, byGroup: "hidden" });
    expect(
      createVaultVisibility(
        draft({ groupMode: "existing", groupId: "work", hidden: true }),
        GROUPS,
      ),
    ).toEqual({ hidden: false, byGroup: "shown" });
  });

  it("shows a vault that starts a group", () => {
    const starts = draft({ groupMode: "create", groupName: "Trips", hidden: true });
    expect(createVaultVisibility(starts, GROUPS)).toEqual({ hidden: false, byGroup: "shown" });
  });

  it("is what the new vault is created with", () => {
    const joins = draft({ displayName: "Notes", groupMode: "existing", groupId: "secret" });
    expect(buildCreateVaultResult(joins, [], GROUPS).settings.vault.hidden).toBe(true);
  });
});
