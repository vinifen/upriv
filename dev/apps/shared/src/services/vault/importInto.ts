import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import type { ChosenItem } from "../../domain/chosen-items";
import { switchMessage } from "../../domain/folder-lists";
import {
  importLeftOutCount,
  importNotesText,
  importStoppedOutCount,
  importStoppedOutText,
  parseImportEnding,
  type ImportEnding,
} from "../../domain/vault-create/importBlocked";
import { parseVaultOpened, type StorageReset } from "../../domain/vault-lifecycle/opened";
import {
  backupCloseFailureToastKey,
  parseCloseVaultOutcome,
  persistenceSkippedToastKey,
  type CloseVaultOutcome,
} from "../lifecycle/VaultLifecycleService";

/** What an import into a closed vault is asked to do (`vault_import_into`). */
export interface ImportIntoInput {
  /** The vault's password, held in RAM for this call only. */
  password: string;
  /** The chosen files and folders, at least one. */
  items: ChosenItem[];
  /** Import without the items the walk found that cannot be imported, as the person chose. */
  leaveOut: boolean;
  /**
   * Back up when it ends: the close writes a backup, also when the vault's
   * backups are off, and none when this is off.
   */
  backup: boolean;
}

/** How an import into a closed vault ended (`vault_import_into`'s answer). */
export interface ImportedInto extends ImportEnding {
  /** The name each chosen item took in the vault's top folder, for those that are there. */
  names: string[];
  /** The files that went in. */
  imported: number;
  /** The unlock found the storage value and its copy differing, and reset both, as every unlock does. */
  storageReset: StorageReset | null;
  /** The vault's close, with its backup. */
  close: CloseVaultOutcome;
}

/** {@link ImportedInto} from the wire; a missing or odd field reads as nothing to report. */
export function parseImportedInto(raw: unknown): ImportedInto {
  const body = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const { names, imported } = body;
  return {
    ...parseImportEnding(body),
    names: Array.isArray(names)
      ? names.filter((name): name is string => typeof name === "string")
      : [],
    imported:
      typeof imported === "number" && Number.isFinite(imported)
        ? Math.max(0, Math.floor(imported))
        : 0,
    storageReset: parseVaultOpened(body).storageReset,
    close: parseCloseVaultOutcome(body.close),
  };
}

type Translate = (key: I18nKey, params?: I18nParams) => string;

/** What is in the vault: one item by the name it took there, several by how many they are. */
function landedText({ names, imported }: ImportedInto, name: string, t: Translate): string {
  if (names.length === 0) return t("toast.import_into_done_nothing", { name });
  const count = String(imported);
  if (names.length === 1) {
    const landed = names[0];
    return imported === 1
      ? t("toast.import_into_done_one", { name, landed })
      : t("toast.import_into_done", { name, landed, count });
  }
  const items = String(names.length);
  return imported === 1
    ? t("toast.import_into_done_items_one", { name, items })
    : t("toast.import_into_done_items", { name, items, count });
}

/**
 * What the import did: the files that came in and those left out, or the
 * stop, with the files that did not get in; then what to know of the files
 * that did ({@link importNotesText}).
 */
function importedIntoLine(result: ImportedInto, name: string, t: Translate): string {
  const notes = importNotesText(result, t);
  if (result.stopped) {
    const { imported } = result;
    if (imported === 0) return t("toast.import_into_stopped_nothing", { name });
    const stopped =
      imported === 1
        ? t("toast.import_into_stopped_one", { name })
        : t("toast.import_into_stopped", { name, count: String(imported) });
    const out = importStoppedOutText(importStoppedOutCount(result), t);
    return [stopped, out, notes].filter(Boolean).join(" ");
  }
  const done = landedText(result, name, t);
  const leftOut = importLeftOutCount(result);
  const left =
    leftOut === 0
      ? ""
      : leftOut === 1
        ? t("toast.import_into_left_out_one")
        : t("toast.import_into_left_out", { count: String(leftOut) });
  return [done, left, notes].filter(Boolean).join(" ");
}

/**
 * The toast an import into `vaultName` ends with: what came in and what was
 * left out, or the stop; then what its close adds (records it left as they
 * were, a backup that failed, an older backup kept for data lost on the
 * disk, or a backup that went to another folder), and a storage value its
 * unlock reset.
 */
export function importedIntoText(result: ImportedInto, vaultName: string, t: Translate): string {
  const parts = [importedIntoLine(result, vaultName, t)];
  const { close } = result;
  if (close.persistenceSkipped) {
    parts.push(t(persistenceSkippedToastKey(close.persistenceSkipped), { name: vaultName }));
  } else if (close.backupFailed) {
    parts.push(t(backupCloseFailureToastKey(close.backupFailure), { name: vaultName }));
  } else {
    if (close.backupKept > 0) {
      parts.push(t("toast.backup_on_lock.kept_lost_data", { name: vaultName }));
    }
    if (close.backupSwitched) parts.push(switchMessage(close.backupSwitched, t, vaultName));
  }
  if (result.storageReset) {
    parts.push(
      t(
        result.storageReset === "saved"
          ? "toast.import_into_storage_reset.saved"
          : "toast.import_into_storage_reset.unsaved",
      ),
    );
  }
  return parts.join(" ");
}
