import type { ChosenItem, PickedFolderGrants } from "@upriv/shared";

/**
 * The picked folders an owner keeps (an export field's one, or what an import
 * into a vault reads), as a hold on each one's storage-access grant.
 */
export interface PickedFolderHold {
  /** The owner keeps exactly `uris`: a new one is held, and one no longer there is let go. */
  keep: (uris: readonly string[]) => void;
  /** The picker answered after the owner stopped waiting: a folder it does not keep is let go. */
  drop: (uri: string) => void;
}

/** Without `grants` (no storage access) the hold does nothing. */
export function createPickedFolderHold(grants: PickedFolderGrants | undefined): PickedFolderHold {
  let held: ReadonlySet<string> = new Set();
  return {
    keep(uris) {
      const next = new Set(uris);
      const before = held;
      held = next;
      for (const uri of next) if (!before.has(uri)) grants?.hold(uri);
      for (const uri of before) if (!next.has(uri)) grants?.release(uri);
    },
    drop(uri) {
      if (!held.has(uri)) grants?.release(uri);
    },
  };
}

/** The picked folders among `items`. A file's access is not the app's to hold or let go. */
export function chosenFolders(items: readonly ChosenItem[]): string[] {
  return items.filter(({ kind }) => kind === "folder").map(({ path }) => path);
}
