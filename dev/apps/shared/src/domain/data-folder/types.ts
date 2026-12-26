import type { DeleteMode } from "../delete-mode";
import type { DeviceRegistry, DeviceSystem } from "../device";
import type { FileNotice } from "../file-notices";
import type { TooNewFile } from "../too-new";
import type {
  Choice,
  ChoiceName,
  DataFolderChoice,
  DeviceGroups,
  FolderState,
  FolderSwitch,
  SkippedChoice,
} from "../folder-lists";

/** How resolve found the data folder this launch (wire `source`). */
export type DataFolderResolveSource =
  /** `UPRIV_DATA_FOLDER`: it wins over the list, and nothing is written for it. */
  | "explicit"
  /** Default: beside the app, the per-user app folder, or Documents/Upriv on a phone. */
  | "default"
  /** A row of this device's data folder list. */
  | "row";

export type DataFolderRelocateNotice = "left_behind" | "move_failed";

export type DataFolderPrivateRoot = "none" | "moved" | "left_behind";

/** How the desktop app was distributed (packaging). */
export type AppDistribution = "portable" | "installed" | "dev";

/** What every answer of `data_folder_resolve` carries. */
interface ResolveAnswerFields {
  /** Set when a Windows install directory still holds `.upriv`, or the move failed. */
  relocateNotice?: DataFolderRelocateNotice;
  relocatePath?: string;
  /** What core did on its own to a file it could not read, carried once. */
  fileNotices: FileNotice[];
  /** Core's set of files a newer Upriv wrote, whole, in every answer. */
  tooNew: TooNewFile[];
}

/** The data folder opened is not the one this device used last. */
export interface DataFolderSwitch extends FolderSwitch {
  /** The one used last. `null` when the list does not say. */
  last: ChoiceName | null;
}

export type DataFolderResolveResult =
  | ({
      status: "found";
      rootPath: string;
      source: DataFolderResolveSource;
      switch: DataFolderSwitch | null;
      /** One above it in the list did not answer: `data_folder_returned` says when it does. */
      awaiting: boolean;
    } & ResolveAnswerFields)
  | ({
      /**
       * The first run: Default holds no data folder, and this device has no
       * row to try. Continue makes one there.
       */
      status: "needs_setup";
      distribution: AppDistribution;
      /** The vaults that ended with the data folder in use, when it was lost. */
      ended: string[];
    } & ResolveAnswerFields)
  | ({
      /**
       * The choice to open did not answer as a data folder, at launch or
       * once the one in use was lost: a search looks for one that does.
       */
      status: "choice_failed";
      choice: ChoiceName;
      reason: FolderState;
      /** The vaults that ended with the data folder in use, when it was lost. */
      ended: string[];
    } & ResolveAnswerFields);

/** `data_folder_list`: every device's group, the choice in use, and where Default is. */
export interface DataFolderListView {
  groups: DeviceGroups<DataFolderChoice>;
  /** The choice this run opened. `null` while none is in use, or the environment sets it. */
  inUse: Choice<DataFolderChoice> | null;
  sessionOnly?: boolean;
  /** Default's folder on a computer. `null` on a phone, where Default is Documents/Upriv. */
  defaultFolder: string | null;
  /** The data folder the environment sets (`UPRIV_DATA_FOLDER`): it wins over the list. */
  explicit: string | null;
}

/** What `data_folder_apply` did. */
export interface DataFolderApplied {
  rootPath: string;
  source: DataFolderResolveSource;
  /** False when only the list changed and the data folder in use stayed. */
  switched: boolean;
  /** A phone's copy of its private data folder, when it asked for one. */
  privateRoot?: DataFolderPrivateRoot;
  /**
   * The first choice does not answer now: the data folder in use stays, and
   * the next launch opens the first one once it is back.
   */
  firstAway: SkippedChoice | null;
  /** The vaults that ended with the lost data folder it replaced. */
  ended: string[];
}

/** `data_folder_returned`: a look at those above the one in use that did not answer. */
export interface DataFolderReturned {
  /** One that answers again. Each is told once. */
  choice: ChoiceName | null;
  /** Another one is still away: worth asking again. */
  waiting: boolean;
}

/** What `data_folder_search` found. */
export interface DataFolderSearchResult {
  /** The first of the list that answers: the next resolve opens it. `null` when none does. */
  found: ChoiceName | null;
  /** Set when it is not the one this device used last. */
  switch: DataFolderSwitch | null;
  /** The vaults that ended with the lost data folder. */
  ended: string[];
}

/**
 * Bootstrap UI prefs that seed a data folder's `settings.toml` **only when
 * it is written new**: a data folder an apply makes, or one whose
 * `settings.toml` is missing. Settings that read are never rewritten from it
 * — see AGENT.md § "Selecting an existing `.upriv`". Today the only pre-root
 * pref is the UI locale. Nested under `bootstrap` on the wire, sent by every
 * resolve and apply.
 */
export type DataFolderBootstrapPrefs = {
  locale: string;
};

/** The data folder list in the app home. */
export const DATA_FOLDER_LIST_FILE = ".upriv-data-folders.toml";

/** Why a plain-text folder cannot be wiped during Delete data folder. */
export type DataFolderPlainKeptReason = "elsewhere" | "away" | "too_new" | "unreadable";

/** One plain-text folder Delete data folder cannot wipe, for the pre-delete warning list. */
export interface DataFolderPlainKeptWarning {
  vault: string;
  reason: DataFolderPlainKeptReason;
  device?: string;
  system?: DeviceSystem;
  path?: string;
}

/** `data_folder_delete_probe`: strictly read-only summary for the Delete data folder modal. */
export interface DataFolderDeleteProbe {
  /** Opaque target identity returned by the preview and checked before erasure. */
  confirmation: string;
  /** Saved path at preview time, or null for Default. */
  rowPath: string | null;
  /** Portable holding-folder name (`Upriv` on Android), used in `<name>_<vaults>`. */
  name: string;
  /** Real vault folders under `vaults/`, hidden and recovery included. */
  vaults: number;
  /** True when this target is the active data folder in use. */
  inUse: boolean;
  /** Recorded overwrite mode when `.upriv/deleting.json` is already present. */
  recorded: DeleteMode | null;
  /** Recorded outside-backups choice when `.upriv/deleting.json` is already present. */
  recordedOutsideBackups: boolean;
  /** True when any vault's `persistence.json` records written outside backups. */
  hasOutsideBackups: boolean;
  /** True when any vault or data-folder metadata file was written by a newer Upriv. */
  tooNew: boolean;
  /** Plain-text folders the delete cannot wipe. */
  plainKept: DataFolderPlainKeptWarning[];
  /** Target data folder's `[devices]` registry for labeling devices in `plainKept`. */
  devices: DeviceRegistry;
}

/** Request payload for `data_folder_delete`. */
export interface DataFolderDeleteRequest {
  /** Opaque target identity returned by the preview and checked before erasure. */
  confirmation: string;
  /** Row number of this device's data folder list, or `null` for Default. */
  row: number | null;
  /** Row's stored path (used by Android native bridge to mount/release the SAF tree). */
  rowPath?: string | null;
  mode: DeleteMode;
  outsideBackups: boolean;
  now?: boolean;
  job: string;
}

/** Result payload from `data_folder_delete`. */
export interface DataFolderDeleteOutcome {
  inUse: boolean;
  outsideKept: boolean;
  plainKept: number;
}

/** Confirmation phrase the user types before starting a fresh data folder delete. */
export function dataFolderDeleteConfirmPhrase(
  probe: Pick<DataFolderDeleteProbe, "name" | "vaults">,
): string {
  return `${probe.name}_${probe.vaults}`;
}
