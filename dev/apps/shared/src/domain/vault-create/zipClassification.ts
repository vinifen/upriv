import type { EmbeddedVaultSettings } from "./applyEmbeddedVaultSettings";
import type { ZipImportLayout } from "./types";

/** What `vault_import_probe` decided about a `.zip`, plus any settings it carries. */
export interface ImportZipClassification {
  embedded: EmbeddedVaultSettings | null;
  zipLayout: ZipImportLayout;
  /** A `.zip` of files carries a file manager layout. A store zip keeps its own. */
  carriesWorkspace: boolean;
  /**
   * The name the new vault takes: the name the file's settings hold, as the
   * person typed it, or else an export's vault folder, the id of the vault it
   * came from. `null` for a zip of documents, named from its file.
   */
  vaultName: string | null;
  /** The settings it carries are a newer Upriv's, so `embedded` is `null`. */
  settingsTooNew: boolean;
  /** How many backups a store copy carries. `0` for a zip of documents. */
  backupCount: number;
}

/**
 * `files_zip` encrypts readable files, and a plain-text export carries its
 * settings and layout in `.upriv-meta/`. Any other successful or settings-less
 * probe is a store copy (`ok: false` still means "no settings", not "documents").
 * A failed files classification is `null` so the wizard blocks that `.zip`.
 */
export function importZipClassificationFromProbe(probed: {
  ok: boolean;
  kind: string;
  embedded: EmbeddedVaultSettings | null;
  carriesWorkspace: boolean;
  vaultName: string | null;
  settingsTooNew: boolean;
  backupCount: number;
}): ImportZipClassification | null {
  if (probed.kind === "files_zip") {
    if (!probed.ok) return null;
    return {
      embedded: probed.embedded,
      zipLayout: "files",
      carriesWorkspace: probed.carriesWorkspace,
      vaultName: probed.vaultName,
      settingsTooNew: probed.settingsTooNew,
      backupCount: 0,
    };
  }
  return {
    embedded: probed.ok ? probed.embedded : null,
    zipLayout: "store",
    carriesWorkspace: false,
    vaultName: probed.ok ? probed.vaultName : null,
    settingsTooNew: probed.ok && probed.settingsTooNew,
    backupCount: probed.ok ? probed.backupCount : 0,
  };
}
