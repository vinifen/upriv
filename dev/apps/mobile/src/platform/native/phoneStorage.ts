import { Platform } from "react-native";
import { isSafContentUri } from "@upriv/shared";

/** The phone's own storage, as the system's screens name it. */
const PHONE_STORAGE = "content://com.android.externalstorage.documents/document/primary%3A";

/** The phone's Downloads folder. */
export const PHONE_DOWNLOADS = `${PHONE_STORAGE}Download`;

/**
 * Where a screen of the system that picks a folder or files opens: the place
 * asked for, or wherever the system chooses. Android 10 and older would choose
 * an empty Recent list, and hide the phone's storage until a menu shows it, so
 * there it opens on that storage.
 */
export function pickerOpensAt(asked?: string | null): string | null {
  if (asked && isSafContentUri(asked)) return asked;
  return Number(Platform.Version) < 30 ? PHONE_STORAGE : null;
}
