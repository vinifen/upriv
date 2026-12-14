import type { DataFolderChoice, DataFolderStatus, ListChanges } from "../../domain/folder-lists";
import type {
  DataFolderApplied,
  DataFolderDeleteOutcome,
  DataFolderDeleteProbe,
  DataFolderDeleteRequest,
  DataFolderListView,
  DataFolderSearchResult,
  DataFolderBootstrapPrefs,
  DataFolderResolveResult,
} from "../../domain/data-folder";

/** What `apply` sends. */
export interface DataFolderApplyRequest {
  /** What the person changed in the list. Empty uses the selection as it is. */
  changes: ListChanges<DataFolderChoice>;
  /** What new settings start with. A data folder whose settings read keeps them. */
  bootstrap: DataFolderBootstrapPrefs;
  /**
   * A phone: the copy of the private app-folder `.upriv` into the folder the
   * list selects runs as this core job. It has no deadline; Stop leaves the
   * original where it was (`job_stopped`). Desktop leaves it out.
   */
  job?: string;
}

/**
 * The data folder: which one this device uses (`resolve`), its list, and the
 * apply that saves the list and opens the folder it selects. Desktop → daemon
 * RPC; phone → in-process core, with the storage-access trees mounted first.
 *
 * `apply` is the only call that changes the data folder in use. Setup, the
 * Gate's screens, and the Data folder window call it; the settings context
 * then reloads.
 */
export interface DataFolderService {
  /**
   * Which data folder this device uses. `bootstrap` seeds the settings of
   * one found without them; settings that read stay as they are.
   */
  resolve(options: {
    bootstrap: DataFolderBootstrapPrefs;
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
   * System Info. A walk of every file, which takes long on a slow drive.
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
   * After the selected folder did not answer at launch: look for one that
   * does, as the job `job`. One that answers becomes the selection.
   */
  search(job: string): Promise<DataFolderSearchResult>;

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
