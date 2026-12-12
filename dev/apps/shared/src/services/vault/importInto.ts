import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { switchesMessage } from "../../domain/folder-lists";
import {
  importLeftOutCount,
  importRenamedText,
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
  /** The chosen file or folder. */
  source: string;
  /**
   * The name it lands under, when `source` does not end in it (a phone's
   * picked folder); left out, core takes the path's own name.
   */
  name?: string;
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
  /**
   * The name the chosen item took in the vault's top folder; empty when the
   * import stopped before it had one.
   */
  name: string;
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
  const { name, imported } = body;
  return {
    ...parseImportEnding(body),
    name: typeof name === "string" ? name : "",
    imported:
      typeof imported === "number" && Number.isFinite(imported)
        ? Math.max(0, Math.floor(imported))
        : 0,
    storageReset: parseVaultOpened(body).storageReset,
    close: parseCloseVaultOutcome(body.close),
  };
}

type Translate = (key: I18nKey, params?: I18nParams) => string;

/**
 * What the import did: the files that came in and those left out, or the
 * stop, with the files that did not get in; then how many names core made
 * portable, when it made any.
 */
function importedIntoLine(result: ImportedInto, name: string, t: Translate): string {
  const landed = result.name;
  const renamed = importRenamedText(result.renamed, t);
  if (result.stopped) {
    if (result.imported === 0) return t("toast.import_into_stopped_nothing", { name });
    const stopped = t("toast.import_into_stopped", { name, landed });
    const out = importStoppedOutText(importStoppedOutCount(result), t);
    return [stopped, out, renamed].filter(Boolean).join(" ");
  }
  const done =
    result.imported === 1
      ? t("toast.import_into_done_one", { name, landed })
      : t("toast.import_into_done", { name, landed, count: String(result.imported) });
  const leftOut = importLeftOutCount(result);
  const left =
    leftOut === 0
      ? ""
      : leftOut === 1
        ? t("toast.import_into_left_out_one")
        : t("toast.import_into_left_out", { count: String(leftOut) });
  return [done, left, renamed].filter(Boolean).join(" ");
}

/**
 * The toast an import into `vaultName` ends with: what came in and what was
 * left out, or the stop; then what its close adds (records it left as they
 * were, a backup that failed, an older backup kept for data lost on the
 * disk, or a backup folder that switched), and a storage value its unlock
 * reset.
 * `vaultNameOf` names the vaults a switch names.
 */
export function importedIntoText(
  result: ImportedInto,
  vaultName: string,
  t: Translate,
  vaultNameOf: (vaultId: string) => string,
): string {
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
    const switched = switchesMessage(close.backupSwitches, t, vaultNameOf);
    if (switched) parts.push(switched);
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
