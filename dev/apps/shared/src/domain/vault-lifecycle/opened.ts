import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { parseSwitch, switchMessage, type FolderSwitch } from "../folder-lists";
import { parseFolderClass, type PlainFolderClass } from "../vault-plain";

/**
 * The open found the sealed storage value and its copy in `vault_settings.toml`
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
   * Files of the vault's store another program had moved, put back in their
   * place.
   */
  blobsReturned: number;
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
  const returned = body.blobsReturned;
  return {
    switched: parseSwitch(body.switched),
    storageReset: reset === "saved" || reset === "unsaved" ? reset : null,
    importKept: body.importKept === true,
    blobsReturned: typeof returned === "number" && returned > 0 ? returned : 0,
    unlockedFolderConfirm: parseUnlockedFolderConfirm(body.unlockedFolderConfirm),
  };
}

/**
 * What the open of the vault named `name` did beyond the unlock, in one
 * toast, since a new toast takes the place of the one before: `null` when
 * nothing is to tell.
 */
export function vaultOpenedToast(
  opened: VaultOpened,
  name: string,
  t: (key: I18nKey, params?: I18nParams) => string,
): { message: string; durationMs?: number } | null {
  const lines: string[] = [];
  if (opened.switched) lines.push(switchMessage(opened.switched, t, name));
  const told = lines.length;
  if (opened.storageReset) {
    lines.push(
      opened.storageReset === "saved"
        ? t("toast.vault_storage_reset.saved", { name })
        : t("toast.vault_storage_reset.unsaved", { name }),
    );
  }
  if (opened.importKept) lines.push(t("toast.vault_import_kept", { name }));
  if (opened.blobsReturned === 1) lines.push(t("toast.blobs_returned_one"));
  if (opened.blobsReturned > 1) {
    lines.push(t("toast.blobs_returned", { count: String(opened.blobsReturned) }));
  }
  if (lines.length === 0) return null;
  const message = lines.join(" ");
  if (lines.length === told) return { message };
  return { message, durationMs: opened.storageReset ? 10_000 : 8000 };
}
