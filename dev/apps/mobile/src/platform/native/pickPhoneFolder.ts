import { Platform } from "react-native";
import { StorageAccessFramework } from "expo-file-system";
import { RpcError, isSafContentUri } from "@upriv/shared";

/** The top of the phone's own storage, as the system's folder screen opens it. */
const PHONE_STORAGE = "content://com.android.externalstorage.documents/document/primary%3A";

/**
 * Where the folder screen opens: the folder asked for, or wherever the system
 * chooses. Android 10 and older would choose an empty Recent list, and hide
 * the phone's storage until a menu shows it, so there it opens on that storage.
 */
function openingFolder(asked: string | null | undefined): string | null {
  if (asked && isSafContentUri(asked)) return asked;
  return Number(Platform.Version) < 30 ? PHONE_STORAGE : null;
}

/**
 * Opens the Android system directory picker (SAF).
 * Returns a persistable `content://` tree URI, or `null` if cancelled.
 *
 * Desktop equivalent: Electron `dialog.showOpenDialog({ openDirectory })`.
 * iOS has no directory SAF equivalent in Expo.
 */
export async function pickPhoneFolder(initialUri?: string | null): Promise<string | null> {
  if (Platform.OS !== "android") {
    throw new RpcError(
      "unsupported_platform",
      "Directory picker is only available on Android (SAF)",
    );
  }

  const result = await StorageAccessFramework.requestDirectoryPermissionsAsync(
    openingFolder(initialUri),
  );
  if (!result.granted) return null;
  const uri = result.directoryUri?.trim();
  return uri && uri.length > 0 ? uri : null;
}
