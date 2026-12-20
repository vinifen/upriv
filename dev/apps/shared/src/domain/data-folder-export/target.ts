/** The choice of this device's data folder list an export copies. */
export interface DataFolderExportTarget {
  /** Its row number, or `null` for Default. */
  row: number | null;
  /** It is the data folder in use: the export holds every vault while it runs. */
  inUse: boolean;
}

/** What a data folder copy holds beside its vaults and settings. */
export interface DataFolderExportInclude {
  /** Each vault's backups in `upriv-backups/`. Off leaves them out. */
  backups: import("../vault-list/export").VaultExportInclude["backups"];
  /** The session logs. Off leaves the copy's logs folder empty. */
  logs: boolean;
}
