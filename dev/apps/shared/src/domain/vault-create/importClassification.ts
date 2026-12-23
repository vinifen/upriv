import {
  parseEmbeddedVaultSettings,
  type EmbeddedVaultSettings,
} from "./applyEmbeddedVaultSettings";
import type { ImportLayout, ImportNote } from "./types";

/**
 * What core looks into before a vault is made from it (`vault_import_probe`).
 * A `.7z` and a folder are read as the job `job`; a `.zip` answers at once.
 */
export type ImportProbeRequest =
  | { kind: "zip"; archivePath: string }
  /** An empty `archivePassword` asks whether the file opens with none. */
  | { kind: "seven_zip"; archivePath: string; archivePassword: string; job: string }
  /** `name`: the picker's, when the path does not end in it (a phone's picked folder). */
  | { kind: "folder"; archivePath: string; name: string; job: string };

/** What core found in the file or folder the person chose. */
export interface ImportClassification {
  /** A vault, which is copied as it is, or ordinary files. */
  layout: ImportLayout;
  /** The vault settings it carries. */
  embedded: EmbeddedVaultSettings | null;
  /** The settings it carries are a newer Upriv's, so `embedded` is `null`. */
  settingsTooNew: boolean;
  /** Its files carry a file manager layout. A vault keeps its own. */
  carriesWorkspace: boolean;
  /**
   * The name the new vault takes: the one its settings hold, as the person
   * typed it, or else its vault folder's, the id of the vault it came from.
   * `null` for ordinary files, which name no vault.
   */
  vaultName: string | null;
  /** How many backups are beside the vault. */
  backupCount: number;
  /** The files and folders beside the vault that are not its own. */
  otherItems: number;
  /** What to say before files that hold a vault go in as files. */
  note: ImportNote | null;
}

/**
 * A folder core could not look into. It goes in as files, and the import's own
 * walk names what cannot be read.
 */
export const ORDINARY_FILES: ImportClassification = {
  layout: "files",
  embedded: null,
  settingsTooNew: false,
  carriesWorkspace: false,
  vaultName: null,
  backupCount: 0,
  otherItems: 0,
  note: null,
};

const IMPORT_NOTES: readonly ImportNote[] = ["several_vaults", "data_folder", "vault_in_7z"];

function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * The answer of `vault_import_probe`; `null` when the password does not open
 * the `.7z`, the one thing it answers with no `ok`.
 */
export function importClassificationFromProbe(
  record: Record<string, unknown>,
): ImportClassification | null {
  if (record.ok !== true) return null;
  const { vaultName, note } = record;
  return {
    layout: record.kind === "store" ? "store" : "files",
    embedded: parseEmbeddedVaultSettings(record),
    settingsTooNew: record.settingsTooNew === true,
    carriesWorkspace: record.carriesWorkspace === true,
    vaultName: typeof vaultName === "string" && vaultName ? vaultName : null,
    backupCount: count(record.backupCount),
    otherItems: count(record.otherItems),
    note: IMPORT_NOTES.find((known) => known === note) ?? null,
  };
}
