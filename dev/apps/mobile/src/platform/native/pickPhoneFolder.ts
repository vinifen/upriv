import { Platform } from "react-native";
import { StorageAccessFramework } from "expo-file-system";
import { RpcError } from "@upriv/shared";
import { pickerOpensAt } from "./phoneStorage";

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
    pickerOpensAt(initialUri),
  );
  if (!result.granted) return null;
  const uri = result.directoryUri?.trim();
  return uri && uri.length > 0 ? uri : null;
}
