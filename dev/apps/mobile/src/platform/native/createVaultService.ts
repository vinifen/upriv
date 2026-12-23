import { Platform } from "react-native";
import { RpcError, type CreateVaultService } from "@upriv/shared";
import {
  nativeOsPathFromImportUri,
  pickImportFolderGrant,
} from "@/features/vaults/file-manager/lib/osFileImport";
import { rpcVaultImportProbe } from "@/lib/rpc";
import { contentTreeFromPickedFile, rememberContentTree } from "./contentTreeImport";
import { nativePickedTrees } from "./pickedTrees";

type DocumentPickerModule = typeof import("expo-document-picker");

function loadDocumentPicker(): DocumentPickerModule {
  try {
    return require("expo-document-picker") as DocumentPickerModule;
  } catch (error) {
    throw new RpcError(
      "not_implemented",
      error instanceof Error ? error.message : "Document picker is unavailable",
    );
  }
}

function fsPathFromPickerUri(uri: string): string {
  const parsed = nativeOsPathFromImportUri(uri);
  if (parsed) return parsed;
  if (uri.startsWith("file://")) {
    try {
      return decodeURIComponent(uri.slice("file://".length));
    } catch {
      return uri.slice("file://".length);
    }
  }
  return uri;
}

/** The phone's create-vault pickers, and the look into what they chose. */
export const nativeCreateVaultService: CreateVaultService = {
  async selectImportPackageForProbe() {
    const DocumentPicker = loadDocumentPicker();
    let result: Awaited<ReturnType<DocumentPickerModule["getDocumentAsync"]>>;
    try {
      result = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        copyToCacheDirectory: true,
        multiple: false,
      });
    } catch (error) {
      throw new RpcError(
        "not_implemented",
        error instanceof Error ? error.message : "Document picker is unavailable",
      );
    }
    if (result.canceled || !result.assets?.[0]) return null;
    const asset = result.assets[0];
    // Core makes the name portable as it stores the file.
    const fileName = asset.name?.trim() || "file";
    const path = fsPathFromPickerUri(asset.uri).trim();
    rememberContentTree(
      contentTreeFromPickedFile({ path, uri: asset.uri, fileName, size: asset.size ?? 0 }),
    );
    return { path, fileName };
  },

  async selectImportFolder() {
    if (Platform.OS !== "android") return null;
    const grant = await pickImportFolderGrant();
    if (!grant) return null;
    // Let go by whoever holds the pick last: the create window, or the create it started.
    nativePickedTrees.hold(grant.directoryUri);
    return { path: grant.directoryUri, fileName: grant.folderName };
  },

  testImportPackagePassword: (password, path, job) =>
    rpcVaultImportProbe({ kind: "seven_zip", archivePath: path, archivePassword: password, job }),

  async readImportPackageSettings({ path, fileName, shape }, job) {
    const found =
      shape === "directory"
        ? await nativePickedTrees.withPickedFolder(path, job, (archivePath) =>
            rpcVaultImportProbe({ kind: "folder", archivePath, name: fileName, job }),
          )
        : await rpcVaultImportProbe({ kind: "zip", archivePath: path });
    // Only a `.7z` has a password to get wrong.
    if (!found) throw new RpcError("invalid_response", "vault_import_probe");
    return found;
  },
};
