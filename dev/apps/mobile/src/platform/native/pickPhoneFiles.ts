import { getUprivCoreNative, type PickedFile } from "upriv-core";
import { pickerOpensAt } from "./phoneStorage";

/** No file screen on this phone: a build without the module that opens one. */
export class FilePickerUnavailableError extends Error {
  constructor() {
    super("FILE_PICKER_UNAVAILABLE");
    this.name = "FilePickerUnavailableError";
  }
}

interface PickPhoneFilesOptions {
  multiple: boolean;
  /** Answer copies in the app's cache, for work that needs a path. */
  copy: boolean;
}

/** Asks for a file, or for several, on the system's file screen. `null` when the person goes back. */
export async function pickPhoneFiles({
  multiple,
  copy,
}: PickPhoneFilesOptions): Promise<PickedFile[] | null> {
  const native = getUprivCoreNative();
  const picked = native
    ? await native.pickFiles(pickerOpensAt() ?? "", multiple, copy)
    : await pickWithExpo(multiple, copy);
  return picked.length > 0 ? picked : null;
}

/** Expo's own picker, for Expo Go and iOS. */
async function pickWithExpo(multiple: boolean, copy: boolean): Promise<PickedFile[]> {
  let DocumentPicker: typeof import("expo-document-picker");
  try {
    DocumentPicker = require("expo-document-picker") as typeof import("expo-document-picker");
  } catch {
    throw new FilePickerUnavailableError();
  }
  const result = await DocumentPicker.getDocumentAsync({
    type: "*/*",
    multiple,
    copyToCacheDirectory: copy,
  });
  return (result.assets ?? []).map(({ uri, name, size }) => ({ uri, name, size: size ?? -1 }));
}
