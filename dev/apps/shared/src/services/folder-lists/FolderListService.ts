import type { FolderStatus, UnlockedFolderInfo } from "../../domain/folder-lists";

export interface SessionPick {
  choice: number | string;
  order: readonly (number | string)[];
  path: string | null;
}

/** Which list a row of the unlocked folder or backup lists belongs to. */
export type FolderStatusList = "unlocked_folder" | "backup_folder";

/**
 * The rows of the unlocked folder and backup lists as this device sees them:
 * each row's status within its own limit, and a vault's unlocked folder here.
 */
export interface FolderListService {
  session?(
    list: FolderStatusList,
    vault: string | null,
    set?: SessionPick,
  ): Promise<SessionPick | null>;
  /** `vaultId` names the vault of a vault's list; `null` is the app's. */
  status(list: FolderStatusList, path: string, vaultId: string | null): Promise<FolderStatus>;
  unlockedFolderInfo(vaultId: string): Promise<UnlockedFolderInfo>;
}
