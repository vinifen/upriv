import { fileNameOfPath, type CreateVaultService } from "@upriv/shared";
import { BRIDGE_ERROR_CODES, RpcError } from "@/lib/errors";
import { rpcPickDirectory, rpcPickFile, rpcVaultImportProbe } from "@/lib/rpc";

/** What a picker chose, with its name; a drive chosen whole is named by its letter. */
function chosen(path: string | null): { path: string; fileName: string } | null {
  return path ? { path, fileName: fileNameOfPath(path) } : null;
}

/** Desktop create-vault pickers, and the look into what they chose. */
export const desktopCreateVaultService: CreateVaultService = {
  selectImportPackageForProbe: async (title) => chosen(await rpcPickFile({ title })),

  selectImportFolder: async (title) => chosen(await rpcPickDirectory(null, title)),

  testImportPackagePassword: (password, path, job) =>
    rpcVaultImportProbe({ kind: "seven_zip", archivePath: path, archivePassword: password, job }),

  async readImportPackageSettings({ path, fileName, shape }, job) {
    const found = await rpcVaultImportProbe(
      shape === "directory"
        ? { kind: "folder", archivePath: path, name: fileName, job }
        : { kind: "zip", archivePath: path },
    );
    // Only a `.7z` has a password to get wrong.
    if (!found) throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, "vault_import_probe");
    return found;
  },
};
