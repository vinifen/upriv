import {
  importZipClassificationFromProbe,
  NO_IMPORT_PACKAGE_PROBE,
  type CreateVaultService,
} from "@upriv/shared";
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
    if (!importFile?.path) return { ...NO_IMPORT_PACKAGE_PROBE, ok: false };
    if (importFile.kind === "backup" || importFile.fileName.toLowerCase().endsWith(".zip")) {
      return { ...NO_IMPORT_PACKAGE_PROBE, ok: true };
    }
    const probed = await rpcVaultImportProbe({
      archivePath: importFile.path,
      archivePassword: password,
      kind: "seven_zip",
      job,
    });
    return probed.ok
      ? {
          ok: true,
          embedded: probed.embedded,
          vaultName: probed.vaultName,
          settingsTooNew: probed.settingsTooNew,
        }
      : { ...NO_IMPORT_PACKAGE_PROBE, ok: false };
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
