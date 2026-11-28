import type { PickedFolderGrants } from "@upriv/shared";

/**
 * The one picked folder an owner keeps (an export field, or the import into
 * a vault), as a hold on its storage-access grant. Another pick replaces it;
 * the same folder picked again is kept as it is.
 */
export interface PickedFolderHold {
  held: () => string | null;
  /** The picker answered with `uri` for this owner. */
  pick: (uri: string) => void;
  /** The picker answered after the owner stopped waiting: the folder is not kept. */
  drop: (uri: string) => void;
  /** The owner is done with its folder: let it go. */
  clear: () => void;
}

/** Without `grants` (no storage access) the owner only remembers the folder. */
export function createPickedFolderHold(grants: PickedFolderGrants | undefined): PickedFolderHold {
  let held: string | null = null;
  return {
    held: () => held,
    pick(uri) {
      if (uri === held) return;
      grants?.hold(uri);
      if (held) grants?.release(held);
      held = uri;
    },
    drop(uri) {
      if (uri !== held) grants?.release(uri);
    },
    clear() {
      if (held) grants?.release(held);
      held = null;
    },
  };
}
