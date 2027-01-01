import type { FolderStatus, SessionPick, UnlockedFolderInfo } from "../../domain/folder-lists";

/** Which list a row of the unlocked folder or backup lists belongs to. */
export type FolderStatusList = "unlocked_folder" | "backup_folder";

/**
 * The rows of the unlocked folder and backup lists as this device sees them:
 * each row's status within its own limit, and a vault's unlocked folder here.
 */
export interface FolderListService {
  /** The choice of a list for this run, once `set` changed it; `null` gives the list back to its order. */
  session(
    list: FolderStatusList,
    vault: string | null,
    set?: SessionPick | null,
  ): Promise<SessionPick | null>;
  /** `vaultId` names the vault of a vault's list; `null` is the app's. */
  status(list: FolderStatusList, path: string, vaultId: string | null): Promise<FolderStatus>;
  unlockedFolderInfo(vaultId: string): Promise<UnlockedFolderInfo>;
}
