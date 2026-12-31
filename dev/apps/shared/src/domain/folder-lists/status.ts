import type { DeviceSystem } from "../device";
import { parseFolderClass, type PlainFolderClass } from "../vault-plain";
import { folderShownName, joinFolder } from "./paths";
import { parseFolderState, type FolderState } from "./switches";

/** The folder Upriv makes, and looks for, in a folder of the data folder list. */
const UPRIV_FOLDER_NAME = "Upriv";

/** Default on a phone: the Upriv folder in the Documents grant. */
export const PHONE_DEFAULT_DATA_FOLDER = `Documents/${UPRIV_FOLDER_NAME}`;

/**
 * A row's status, for its line in a list: whether the folder answers and
 * takes a write (tier 2), then what it holds (tier 3). Each row is its own
 * `folder_status` call, with its own limit.
 */
export interface FolderStatusDetails {
  freeBytes: number | null;
  /** Unlocked folders: the vaults open there now. */
  openVaults: string[];
  /** Unlocked folders: plain-text folders this device left there. */
  plainLeft: number;
  /** Unlocked folders: an encrypted vault's folder cannot live on this file system. */
  noEncryptedFolder: boolean;
  /** Backups: the zips it holds, and their size. */
  zips: number;
  zipBytes: number;
  /** Backups of a vault: the size of its next zip. */
  nextZipBytes: number | null;
  /** Backups: a cloud service syncs the folder, so a zip there still has to upload. */
  cloud: boolean;
}

/** What the folder of a row says of its name, which it holds itself. */
export interface FolderNameStatus {
  /** The name it decides, empty for one named so; `null` while what the list keeps stands. */
  text: string | null;
  /** Why the name cannot change now: the folder does not answer, or a newer Upriv named it. */
  locked: "away" | "too_new" | null;
  /** For a folder with no name yet: that of the other folder Upriv made in the same place. */
  suggested: string | null;
}

/** A folder that says nothing of its name. */
export const NO_FOLDER_NAME: FolderNameStatus = { text: null, locked: null, suggested: null };

export interface FolderStatus {
  state: FolderState;
  /** Where the row's folder is, when its drive has another letter or mount point than its path. */
  foundAt: string | null;
  name: FolderNameStatus;
  details: FolderStatusDetails | null;
}

/**
 * What a folder of the data folder list holds, once it answers. A `.upriv`
 * folder is a data folder (`valid`); `unrecognized` is an entry named
 * `.upriv` that is not a folder, which Upriv leaves as it is.
 */
export type DataFolderContent = "valid" | "deleting" | "empty" | "unrecognized" | "unreadable";

/**
 * Where a choice lands in the folder it names: the data folder there, else
 * one in its Upriv folder, else a new Upriv folder (core's rule).
 */
export interface DataFolderLanding {
  /** The Upriv folder of a row's folder that it opens; `null` for the folder itself and for Default. */
  inside: string | null;
  /** The folder does not exist yet: choosing it makes it. */
  newFolder: boolean;
  /** The other data folders the row's folder holds beside the one used. */
  others: number;
}

export interface DataFolderStatus {
  state: FolderState;
  content: DataFolderContent | null;
  /** A valid data folder: its vaults (hidden ones not counted) and about how much it holds. */
  details: { vaults: number; sizeBytes: number } | null;
  /** Where the folder lives (`local`, `removable`, `network`, `cloud`) when it answers. */
  class?: PlainFolderClass | null;
  /** Where the rule landed; `null` when it did not run (a refused path, a failed check). */
  lands?: DataFolderLanding | null;
  /** Where the row's data folder is, when its drive has another letter or mount point. */
  foundAt?: string | null;
  /** `null` for Default, which no one names. */
  name?: FolderNameStatus | null;
}

function num(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

function parseFolderName(raw: unknown): FolderNameStatus {
  if (typeof raw !== "object" || raw === null) return NO_FOLDER_NAME;
  const body = raw as Record<string, unknown>;
  return {
    text: typeof body.text === "string" ? body.text : null,
    locked: body.locked === "away" || body.locked === "too_new" ? body.locked : null,
    suggested: typeof body.suggested === "string" ? body.suggested : null,
  };
}

export function parseFolderStatus(raw: unknown): FolderStatus {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const details =
    typeof body.details === "object" && body.details !== null
      ? (body.details as Record<string, unknown>)
      : null;
  return {
    state: parseFolderState(body.state),
    foundAt: typeof body.foundAt === "string" ? body.foundAt : null,
    name: parseFolderName(body.name),
    details: details
      ? {
          freeBytes: typeof details.freeBytes === "number" ? details.freeBytes : null,
          openVaults: Array.isArray(details.openVaults)
            ? details.openVaults.filter((name): name is string => typeof name === "string")
            : [],
          plainLeft: num(details.plainLeft),
          noEncryptedFolder: details.noEncryptedFolder === true,
          zips: num(details.zips),
          zipBytes: num(details.zipBytes),
          nextZipBytes: typeof details.nextZipBytes === "number" ? details.nextZipBytes : null,
          cloud: details.cloud === true,
        }
      : null,
  };
}

const CONTENTS = new Set<DataFolderContent>([
  "valid",
  "deleting",
  "empty",
  "unrecognized",
  "unreadable",
]);

export function parseDataFolderStatus(raw: unknown): DataFolderStatus {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const content =
    typeof body.content === "string" && CONTENTS.has(body.content as DataFolderContent)
      ? (body.content as DataFolderContent)
      : null;
  const details =
    typeof body.details === "object" && body.details !== null
      ? (body.details as Record<string, unknown>)
      : null;
  return {
    state: parseFolderState(body.state),
    content,
    details: details ? { vaults: num(details.vaults), sizeBytes: num(details.sizeBytes) } : null,
    class: parseFolderClass(body.class),
    lands: parseLanding(body.lands),
    foundAt: typeof body.foundAt === "string" ? body.foundAt : null,
    name: parseFolderName(body.name),
  };
}

function parseLanding(raw: unknown): DataFolderLanding | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  return {
    inside: typeof body.inside === "string" && body.inside !== "" ? body.inside : null,
    newFolder: body.newFolder === true,
    others: num(body.others),
  };
}

/**
 * The folder a choice of the data folder list opens, as its row shows it:
 * Default's landed folder (`defaultFolder` on a computer, Documents/Upriv on
 * a phone), or the row's folder with the Upriv folder it landed in.
 */
export function landedFolderShown(
  system: DeviceSystem,
  rowPath: string | null,
  defaultFolder: string | null,
  lands: DataFolderLanding | null | undefined,
): string | null {
  const phone = system === "android";
  if (rowPath === null) return phone ? PHONE_DEFAULT_DATA_FOLDER : defaultFolder;
  const inside = lands?.inside ?? null;
  if (phone) {
    const shown = folderShownName(rowPath);
    return inside ? `${shown}/${inside}` : shown;
  }
  return inside ? joinFolder(system, rowPath, inside) : rowPath;
}
