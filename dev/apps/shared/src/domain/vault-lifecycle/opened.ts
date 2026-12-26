import type { I18nKey } from "../../i18n/catalog";
import { parseSwitch, type FolderSwitch } from "../folder-lists";
import { parseFolderClass, type PlainFolderClass } from "../vault-plain";

/**
 * The open found the sealed storage value and its copy in `config.toml`
 * disagreeing: the vault opened encrypted with no unlocked folder, and both
 * values went back to the default. `unsaved` when a write failed, so the
 * next unlock writes it.
 */
export type StorageReset = "saved" | "unsaved";

/** Destination waiting for user confirmation before extracting or mounting. */
export interface UnlockedFolderConfirm {
  path: string;
  class: PlainFolderClass | null;
}

/** What an open did beyond the unlock (core `VaultOpened`). */
export interface VaultOpened {
  /** A plain-text vault's files are in another folder than last time. */
  switched: FolderSwitch | null;
  storageReset: StorageReset | null;
  /**
   * The vault's import had been cut off, and this unlock kept what got in:
   * it is a vault like any other now.
   */
  importKept: boolean;
  /**
   * Plain-text vault destination not yet approved inside the encrypted index:
   * nothing was extracted until the user confirms or declines.
   */
  unlockedFolderConfirm: UnlockedFolderConfirm | null;
}

function parseUnlockedFolderConfirm(raw: unknown): UnlockedFolderConfirm | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  if (typeof body.path !== "string" || body.path.length === 0) return null;
  return {
    path: body.path,
    class: parseFolderClass(body.class),
  };
}

/** A `vault_open` answer, from the wire. */
export function parseVaultOpened(raw: unknown): VaultOpened {
  const body = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const reset = body.storageReset;
  return {
    switched: parseSwitch(body.switched),
    storageReset: reset === "saved" || reset === "unsaved" ? reset : null,
    importKept: body.importKept === true,
    unlockedFolderConfirm: parseUnlockedFolderConfirm(body.unlockedFolderConfirm),
  };
}

/** The toast after an open that reset its storage value. */
export function storageResetToastKey(reset: StorageReset): I18nKey {
  return reset === "saved"
    ? "toast.vault_storage_reset.saved"
    : "toast.vault_storage_reset.unsaved";
}
