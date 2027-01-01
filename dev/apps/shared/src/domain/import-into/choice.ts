import type { ChosenItem } from "../chosen-items";
import type { JobProgressCopy } from "../jobs/progress";

/** The import window while its import runs: it measures nothing, so it names what it does. */
export const IMPORT_INTO_PROGRESS_COPY: JobProgressCopy = {
  measuring: "vault.status.importing",
  copying: "vault.status.importing",
  finishing: "vault.status.importing",
};

/** What the import window chose: the files and folders, and its Back up when it ends switch. */
export interface ImportIntoChoice {
  items: ChosenItem[];
  backup: boolean;
}
