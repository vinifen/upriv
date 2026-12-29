import type { I18nKey } from "../../i18n/catalog";
import { isRpcError } from "../core-rpc/errors";
import { fileBaseName } from "../file-tree/treeUtils";
import type { VaultFileContent } from "../file-tree/types";
import type { InfoTranslate } from "../info/types";
import { VAULT_ERROR_CODES } from "../vault/errors/codes";
import { editorText, withLineEndingOf } from "./lineEndings";
import { FileNotTextError, FilePreviewTooLargeError } from "./previewErrors";
import type { VaultWorkspaceState } from "./workspaceTypes";

/**
 * Each pass writes what was typed while the previous write was in flight. Past
 * this, the text is still moving and the caller must not close the vault.
 */
export const MAX_DRAFT_SAVE_PASSES = 8;

/**
 * How a save ended:
 *
 * - `saved`: the vault holds the text;
 * - `changed`: something else wrote the file since the draft began, so nothing
 *   was written and the person decides;
 * - `unread`: the file does not read, so nothing was written over it;
 * - `too_large`: the text is over what one save writes;
 * - `failed`: the write did not land, or the text kept changing.
 */
export type DraftSaveStatus = "saved" | "changed" | "unread" | "too_large" | "failed" | "cancelled";

export interface DraftSaver {
  readFile: (vaultId: string, path: string) => Promise<VaultFileContent | null>;
  writeFile: (vaultId: string, path: string, content: string) => Promise<unknown>;
  /** The vault's workspace right now, with every `markSaved` before the call in it. */
  workspaceOf: (vaultId: string) => VaultWorkspaceState | null;
  /** The vault holds `text` in `path` (`mark_saved`). */
  markSaved: (vaultId: string, path: string, text: string) => void;
  isCancelled: () => boolean;
}

/**
 * Write the draft of `path` with the line ending its file has. The file is
 * read first: a version another app wrote since the draft began is never
 * written over, unless `overwrite` says the person chose the draft.
 */
export async function saveDraft(
  saver: DraftSaver,
  vaultId: string,
  path: string,
  overwrite = false,
): Promise<DraftSaveStatus> {
  for (let pass = 0; pass < MAX_DRAFT_SAVE_PASSES; pass += 1) {
    const workspace = saver.workspaceOf(vaultId);
    if (!workspace?.dirtyPaths.includes(path)) return "saved";
    if (saver.isCancelled()) return "cancelled";
    const draft = workspace.editorDrafts[path];
    if (!draft) return "failed";

    /** The file's text; `null` when it is gone, or is no text the editor can show. */
    let stored: string | null = null;
    let otherVersion = false;
    try {
      stored = (await saver.readFile(vaultId, path))?.content ?? null;
    } catch (error) {
      if (!(error instanceof FileNotTextError || error instanceof FilePreviewTooLargeError)) {
        return "unread";
      }
      otherVersion = true;
    }
    if (saver.isCancelled()) return "cancelled";
    if (stored === null || editorText(stored) !== draft.text) {
      if (stored !== null) otherVersion = editorText(stored) !== draft.base;
      // Only the version the person was asked about: what a later pass finds is newer.
      if (otherVersion && !(overwrite && pass === 0)) return "changed";
      try {
        const content = stored === null ? draft.text : withLineEndingOf(stored, draft.text);
        await saver.writeFile(vaultId, path, content);
      } catch (error) {
        const tooLarge = isRpcError(error) && error.code === VAULT_ERROR_CODES.FILE_TOO_LARGE;
        return tooLarge ? "too_large" : "failed";
      }
    }
    saver.markSaved(vaultId, path, draft.text);
  }
  return saver.workspaceOf(vaultId)?.dirtyPaths.includes(path) ? "failed" : "saved";
}

export type DirtyDraftsSaved =
  | { status: "saved" }
  | { status: "cancelled" }
  /** The first file that did not save; the ones after it were not tried. */
  | { status: Exclude<DraftSaveStatus, "saved" | "cancelled">; vaultId: string; path: string };

/**
 * Write every unsaved draft of the vaults before the caller closes them. A
 * draft typed into while another was being written is written again.
 */
export async function saveDirtyVaultDrafts(
  saver: DraftSaver,
  vaultIds: readonly string[],
): Promise<DirtyDraftsSaved> {
  const dirty = () =>
    vaultIds.flatMap((vaultId) =>
      (saver.workspaceOf(vaultId)?.dirtyPaths ?? []).map((path) => ({ vaultId, path })),
    );
  let waiting = dirty();
  for (let pass = 0; pass < MAX_DRAFT_SAVE_PASSES && waiting.length > 0; pass += 1) {
    for (const { vaultId, path } of waiting) {
      const status = await saveDraft(saver, vaultId, path);
      if (status === "cancelled") return { status };
      if (status !== "saved") return { status, vaultId, path };
    }
    waiting = dirty();
  }
  return waiting.length > 0 ? { status: "failed", ...waiting[0]! } : { status: "saved" };
}

/** Why a save from the file manager left its draft in the tab. */
export function draftSaveToastKey(status: DraftSaveStatus): I18nKey {
  if (status === "unread") return "modal.file_manager.toast.read_failed";
  if (status === "too_large") return "error.vault_file_too_large";
  return "modal.file_manager.toast.save_failed";
}

const DRAFT_SAVE_ERROR_I18N_KEYS = {
  changed: "modal.file_manager.changed.before_lock",
  unread: "modal.file_manager.unsaved.unread",
  too_large: "modal.file_manager.unsaved.failed",
  failed: "modal.file_manager.unsaved.failed",
} as const satisfies Record<Exclude<DraftSaveStatus, "saved" | "cancelled">, I18nKey>;

/** Why a vault's drafts were not saved, naming the file, so it does not close. */
export function draftSaveErrorText(
  failed: Extract<DirtyDraftsSaved, { path: string }>,
  t: InfoTranslate,
): string {
  return t(DRAFT_SAVE_ERROR_I18N_KEYS[failed.status], { name: fileBaseName(failed.path) });
}
