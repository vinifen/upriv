import { importZipClassificationFromProbe, type CreateVaultService } from "@upriv/shared";
import { rpcPickDirectory, rpcPickFile, rpcVaultImportProbe } from "@/lib/rpc";

/** Desktop create-vault import picker + archive probe. */
export const desktopCreateVaultService: CreateVaultService = {
  async selectImportPackageForProbe(title) {
    const path = await rpcPickFile({ title });
    if (!path) return null;
    const fileName = path.split(/[/\\]/).pop() ?? path;
    return { path, fileName };
  },

  async selectImportFolder(title) {
    const path = await rpcPickDirectory(null, title);
    if (!path) return null;
    const fileName = path.split(/[/\\]/).pop() ?? path;
    return { path, fileName };
  },

  async testImportPackagePassword(password, importFile, job) {
    if (!importFile?.path) return { ok: false, embedded: null, vaultName: null };
    if (importFile.kind === "backup" || importFile.fileName.toLowerCase().endsWith(".zip")) {
      return { ok: true, embedded: null, vaultName: null };
    }
    const probed = await rpcVaultImportProbe({
      archivePath: importFile.path,
      archivePassword: password,
      kind: "seven_zip",
      job,
    });
    return probed.ok
      ? { ok: true, embedded: probed.embedded, vaultName: probed.vaultName }
      : { ok: false, embedded: null, vaultName: null };
  },

  async readImportPackageSettings(importFile) {
    if (!importFile.path.trim()) return null;
    const probed = await rpcVaultImportProbe({
      archivePath: importFile.path,
      kind: "store_zip",
    });
    return importZipClassificationFromProbe(probed);
  },
};
