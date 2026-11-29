/**
 * The storage-access grants behind folders picked on a phone: the folders an
 * export writes into (the Data folder window's Export a copy, the vault
 * export's `.zip` and `.7z` folders, the backup export), and the folder an
 * import into a vault reads. Each one holds the folder it keeps and lets it
 * go when it is replaced or its owner is done with it. Android drops the
 * picker's access only once nothing holds that folder and no job reaches it,
 * so two owners may keep the same folder.
 */
export interface PickedFolderGrants {
  hold(folder: string): void;
  release(folder: string): void;
}
