import { Platform } from "react-native";
import { RpcError, type CreateVaultService } from "@upriv/shared";
import {
  nativeOsPathFromImportUri,
  pickImportFolderGrant,
} from "@/features/vaults/file-manager/lib/osFileImport";
import { rpcVaultImportProbe } from "@/lib/rpc";
import { contentTreeFromPickedFile, rememberContentTree } from "./contentTreeImport";
import { nativePickedTrees } from "./pickedTrees";
import { pickPhoneFiles } from "./pickPhoneFiles";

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
    const picked = await pickPhoneFiles({ multiple: false, copy: true });
    if (!picked) return null;
    const [file] = picked;
    // Core makes the name portable as it stores the file.
    const fileName = file.name.trim() || "file";
    const path = fsPathFromPickerUri(file.uri);
    rememberContentTree(
      contentTreeFromPickedFile({ path, uri: file.uri, fileName, size: Math.max(0, file.size) }),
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
