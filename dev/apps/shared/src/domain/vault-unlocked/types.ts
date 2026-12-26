import type { FolderState, SkippedChoice } from "../folder-lists";
import type { PlainFolderClass } from "../vault-plain";

/**
 * `vault_unlocked_destination`: where an unlock would put a vault's files on
 * this device, found before the password with nothing made or saved. Core is
 * the source of these fields.
 */
export type UnlockedDestination =
  /** No folder is wanted: an encrypted vault whose folder is off, or a device that mounts none. */
  | { outcome: "off" }
  /** A folder is wanted and this device's lists name none. */
  | { outcome: "unset" }
  /**
   * The first folder of the list that works. `class` says where it
   * physically is, and `skipped` why the first of the list is not used.
   */
  | {
      outcome: "folder";
      path: string;
      class: PlainFolderClass | null;
      skipped: SkippedChoice | null;
    }
  /** No folder of the list works; `path` and `reason` are the first one's. */
  | { outcome: "unavailable"; path: string; reason: FolderState };
