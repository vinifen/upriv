import type {
  Choice,
  DataFolderChoice,
  DataFolderStatus,
  ListChanges,
} from "../../domain/folder-lists";
import type {
  DataFolderApplied,
  DataFolderDeleteOutcome,
  DataFolderDeleteProbe,
  DataFolderDeleteRequest,
  DataFolderListView,
  DataFolderGivenUp,
  DataFolderReturned,
  DataFolderSearchResult,
  InitialAppSettings,
  DataFolderResolveResult,
} from "../../domain/data-folder";

/** What `apply` sends. */
export interface DataFolderApplyRequest {
  /** What the person changed in the list. Empty leaves it as it is. */
  changes: ListChanges<DataFolderChoice>;
  /** What new settings start with. A data folder whose settings read keeps them. */
  initialSettings: InitialAppSettings;
  /**
   * The choice to open until Upriv closes, wherever it is in the list. Left
   * out, the first one opens when the change put another there or took the
   * one in use off the list; the one in use stays otherwise.
   */
  open?: Choice<DataFolderChoice>;
}

/**
 * The data folder: which one this device uses (`resolve`), its list, and the
 * apply that saves the list and opens a folder of it. Desktop → daemon
 * RPC; phone → in-process core, with the storage-access trees mounted first.
 *
 * `apply` is the only call that changes the data folder in use. Setup, the
 * Gate's screens, and the Data folder window call it; the settings context
 * then reloads.
 */
export interface DataFolderService {
  /**
   * Which data folder this device uses. `initialSettings` seeds the settings of
   * one found without them; settings that read stay as they are.
   */
  resolve(options: {
    initialSettings: InitialAppSettings;
    explicitPath?: string | null;
    /** Debug-only; honored by the daemon only when `UPRIV_DEV` is set. */
    binaryDir?: string | null;
  }): Promise<DataFolderResolveResult>;

  /**
   * Every device's group of the data folder list, and where Default is. A
   * list file that does not parse is renamed aside and reads as a new list.
   */
  list(): Promise<DataFolderListView>;

  /**
   * The bytes of every file in the data folder in use (its `.upriv`), for
   * App Info. A walk of every file, which takes long on a slow drive.
   */
  size(): Promise<number>;

  /**
   * The files Upriv renamed aside because they did not parse, by name, for
   * Info: the vault `vaultId`'s, or with none the data folder's and its
   * list's.
   */
  quarantinedFiles(vaultId?: string): Promise<string[]>;

  /** The status of a folder of the list: `null` is Default. Each its own call and limit. */
  status(path: string | null): Promise<DataFolderStatus>;

  apply(request: DataFolderApplyRequest): Promise<DataFolderApplied>;

  /**
   * After the data folder to open did not answer: open the first of the list
   * that does, as the job `job`. The list stays as it is.
   */
  search(job: string): Promise<DataFolderSearchResult>;

  /**
   * Whether a data folder above the one in use, which did not answer when
   * Upriv opened, is back. Each is told once.
   */
  returned(): Promise<DataFolderReturned>;

  /**
   * Give up the opening under way, whose drive does not answer: what waits
   * for that data folder fails, and its late answers change nothing. The list
   * and another data folder open at once.
   */
  giveUp(): Promise<DataFolderGivenUp>;

  /** Where Add folder's picker starts on desktop (`~/Documents/Upriv`). */
  suggestedPath(): Promise<string>;

  /**
   * Native folder picker when available; otherwise `null`.
   * `defaultPath` pre-selects that folder in the dialog when supported.
   * `title` is best-effort: desktop usually honors it; Android may ignore it.
   */
  pickFolder(defaultPath?: string | null, title?: string | null): Promise<string | null>;

  /** Strictly read-only summary for the Delete data folder modal (`row: null` is Default). */
  deleteProbe(row: number | null, rowPath?: string | null): Promise<DataFolderDeleteProbe>;

  /** Delete `.upriv` of `request.row` (`null` is Default) as a job on the Delete lane. */
  deleteDataFolder(request: DataFolderDeleteRequest): Promise<DataFolderDeleteOutcome>;
}
