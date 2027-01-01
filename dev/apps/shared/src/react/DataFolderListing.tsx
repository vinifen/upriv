import { createContext, useContext } from "react";

/** What the Gate asks of the vault list for one opening of a data folder. */
export interface DataFolderListing {
  /** The vaults are in, and the groups, or why they did not load. */
  done: () => void;
  /** The vaults did not load: the opening failed. */
  failed: (error: unknown) => void;
}

const DataFolderListingContext = createContext<DataFolderListing | null>(null);

/**
 * The Gate's ask, for the vault list to answer: a new one for each opening,
 * once the settings of its data folder are in, and `null` until then. The
 * cover stays up until the answer.
 */
export const DataFolderListingProvider = DataFolderListingContext.Provider;

export function useDataFolderListing(): DataFolderListing | null {
  return useContext(DataFolderListingContext);
}
