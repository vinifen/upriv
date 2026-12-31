import { isRpcError } from "../core-rpc/errors";
import { replaceRefusedCharacters } from "../format/nameCharacters";
import { normalizeStoredName } from "../format/storedName";
import { utf16Prefix } from "../format/utf16";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "./constants";
import { validateDisplayName, type DisplayNameValidationCode } from "./displayName";
import { VAULT_ERROR_CODES } from "./errors/codes";
import type { ErrorMessage } from "./errors/insufficientRam";
import { displayNameErrorMessage } from "./errors/nameMessages";
import { isUprivFolderName, sameVaultId, vaultIdOf } from "./vaultId";

/**
 * A name no other vault takes, and what holds it (core `TakenName`): `id` is
 * its folder form, which the name of another vault may share.
 */
export type TakenVaultName =
  /** The vault named `vault`. */
  | { id: string; reason: "vault"; vault: string }
  /** A folder of `upriv-backups/` that belongs to no vault of the list. */
  | { id: string; reason: "backups_folder" };

export type VaultNameValidationCode =
  | DisplayNameValidationCode
  /** The folder of a vault with this name would be one of Upriv's own. */
  | "reserved_by_upriv"
  | "taken";

/** `raw` as a taken name; `null` when it is none this Upriv knows. */
export function parseTakenVaultName(raw: unknown): TakenVaultName | null {
  const { id, reason, vault } = (raw ?? {}) as Record<string, unknown>;
  if (typeof id !== "string") return null;
  if (reason === "backups_folder") return { id, reason };
  return reason === "vault" && typeof vault === "string" ? { id, reason, vault } : null;
}

/** The names the vaults of the list hold. */
export function vaultNamesTaken(
  vaults: readonly { id: string; displayName: string }[],
): TakenVaultName[] {
  return vaults.map(({ id, displayName }) => ({ id, reason: "vault", vault: displayName }));
}

/** What holds the name `name` among `taken`: a blank name is never taken. */
export function vaultNameHolder(
  name: string,
  taken: readonly TakenVaultName[],
): TakenVaultName | null {
  const id = vaultIdOf(normalizeStoredName(name));
  return (id && taken.find((holder) => sameVaultId(holder.id, id))) || null;
}

/** What the name of a vault breaks, as core `normalize_and_validate_display_name`, or `taken`. */
export function validateVaultName(
  name: string,
  taken: readonly TakenVaultName[],
): VaultNameValidationCode | null {
  const code = validateDisplayName(name);
  if (code) return code;
  // The folder may break a rule its name does not: "Cón" is `con`.
  const id = vaultIdOf(normalizeStoredName(name));
  if (isUprivFolderName(id)) return "reserved_by_upriv";
  return validateDisplayName(id) ?? (vaultNameHolder(name, taken) ? "taken" : null);
}

/** Why `name` is taken, for the person who typed it. */
function takenNameMessage(name: string, holder: TakenVaultName): ErrorMessage {
  if (holder.reason === "backups_folder") {
    return { key: "vault.name.taken_by_backups_folder", params: { name: holder.id } };
  }
  return normalizeStoredName(holder.vault) === normalizeStoredName(name)
    ? { key: "vault.create.error.duplicate" }
    : { key: "vault.name.same_folder", params: { vault: holder.vault, id: holder.id } };
}

/** What is wrong with the name of a vault, as its field says it; `null` when nothing is. */
export function vaultNameMessage(
  name: string,
  taken: readonly TakenVaultName[],
): ErrorMessage | null {
  const code = validateVaultName(name, taken);
  switch (code) {
    case null:
      return null;
    case "reserved_by_upriv":
      return { key: "vault.name.reserved_by_upriv" };
    case "taken": {
      const holder = vaultNameHolder(name, taken);
      return holder && takenNameMessage(name, holder);
    }
    default:
      return displayNameErrorMessage(code);
  }
}

/**
 * What stops the vault `vault` from taking the name `name`; `null` when nothing
 * does, or when it is the name it has.
 */
export function vaultRenameMessage(
  vault: { id: string; display_name: string },
  name: string,
  taken: readonly TakenVaultName[],
): ErrorMessage | null {
  if (normalizeStoredName(name) === normalizeStoredName(vault.display_name)) return null;
  return vaultNameMessage(
    name,
    taken.filter((holder) => holder.id !== vault.id),
  );
}

/**
 * Why core refused the name `name` for a vault (`vault_name_taken`), which the
 * list may not have said yet; `null` for any other error.
 */
export function vaultNameTakenMessage(error: unknown, name: string): ErrorMessage | null {
  if (!isRpcError(error) || error.code !== VAULT_ERROR_CODES.VAULT_NAME_TAKEN) return null;
  const holder = parseTakenVaultName(error.details);
  return holder && takenNameMessage(name, holder);
}

/** `name` cut to `room` UTF-16 units, with nothing at its end that a name cannot end in. */
function cutName(name: string, room: number): string {
  return utf16Prefix(name, room).replace(/[ .]+$/, "");
}

/** `raw` as a name a vault may have: `_` for what no name holds, and "vault" when nothing else does. */
function suggestVaultName(raw: string): string {
  const name = cutName(
    normalizeStoredName(replaceRefusedCharacters(raw)),
    VAULT_DISPLAY_NAME_MAX_LENGTH,
  );
  return validateVaultName(name, []) ? "vault" : name;
}

/** `name` and `suffix`, `name` cut so that both fit. */
function nameWithSuffix(name: string, suffix: string): string {
  return `${cutName(name, VAULT_DISPLAY_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
}

/** `raw` as a vault's name with `suffix`, then the first number that nothing in `taken` holds. */
function freeNameWithSuffix(raw: string, suffix: string, taken: readonly TakenVaultName[]): string {
  const name = suggestVaultName(raw);
  let free = nameWithSuffix(name, suffix);
  for (let number = 2; validateVaultName(free, taken); number += 1) {
    free = nameWithSuffix(name, `${suffix} ${number}`);
  }
  return free;
}

/** A name like `base` that nothing in `taken` holds: `base` itself, or `base 2`, `base 3`, … */
export function freeVaultName(base: string, taken: readonly TakenVaultName[]): string {
  return freeNameWithSuffix(base, "", taken);
}

/** The name of a vault made from a backup of `source`: `{source} backup`, then `{source} backup 2`. */
export function backupVaultName(source: string, taken: readonly TakenVaultName[]): string {
  return freeNameWithSuffix(source, " backup", taken);
}
