import { createVaultImportNeedsArchivePassword, createVaultMakesNewStore } from "./importKind";
import type { CreateVaultDraft, CreateVaultPasswords } from "./types";

/**
 * The wizard asks for a new vault password with its confirmation: a vault
 * from scratch, an import that wraps its files in a new store, or a `.7z`
 * whose vault takes a password of its own, which a `.7z` with no password
 * always does. A `.7z` whose vault opens with the `.7z`'s password asks for
 * that one only, and a vault copied as it is keeps the password it has.
 */
export function createVaultSetsPassword(draft: CreateVaultDraft): boolean {
  if (createVaultImportNeedsArchivePassword(draft)) return draft.vaultPasswordChoice === "own";
  return createVaultMakesNewStore(draft);
}

/**
 * The password the new vault is sealed with, as the person typed it, for the
 * weakness lines. `null` for a vault copied as it is, which keeps its own.
 */
export function createVaultNewPassword(draft: CreateVaultDraft): string | null {
  if (createVaultImportNeedsArchivePassword(draft) && draft.vaultPasswordChoice === "archive") {
    return draft.archivePassword;
  }
  return createVaultSetsPassword(draft) ? draft.password : null;
}

/** What the finished wizard hands over to make the vault. */
export function createVaultPasswords(draft: CreateVaultDraft): CreateVaultPasswords {
  const vault = createVaultNewPassword(draft) ?? "";
  return createVaultImportNeedsArchivePassword(draft)
    ? { vault, archive: draft.archivePassword }
    : { vault };
}
