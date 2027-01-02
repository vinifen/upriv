/**
 * The storage-access grants behind folders picked on a phone: the folders an
 * export writes into (Export data folder, the vault export's `.zip` and
 * `.7z` folders, the backup export), and the folders an import into a vault
 * reads. Each owner holds the folders it keeps and lets one go when it is
 * replaced or the owner is done with it. Android drops the picker's access
 * only once nothing holds that folder and no job reaches it, so two owners
 * may keep the same folder.
 */
export interface PickedFolderGrants {
  hold(folder: string): void;
  release(folder: string): void;
}
