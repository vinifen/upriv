import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { errorDisplayI18nKey } from "../../errors";
import { resolveVaultListStatus, type VaultRow } from "../../vault/types";
import {
  dataFolderCanDeleteInUse,
  dataFolderCanExport,
  dataFolderExportPending,
} from "../canExport";
import { VAULT_ERROR_CODES } from "../../vault/errors/codes";
import { DATA_FOLDER_EXPORT_ERROR_CODES } from "../errors";

function row(id: string, session: VaultRow["session"] = null): VaultRow {
  return { id, displayName: id, session, storageMode: "encrypted" };
}

describe("dataFolderCanExport", () => {
  it("allows closed vaults, vaults in recovery, and an empty data folder", () => {
    expect(dataFolderCanExport([row("a"), row("b", "recovery")])).toBe(true);
    expect(dataFolderCanExport([])).toBe(true);
  });

  it("refuses an open or closing vault", () => {
    expect(dataFolderCanExport([row("a"), row("b", "open")])).toBe(false);
    expect(dataFolderCanExport([row("a", "closing")])).toBe(false);
  });

  it("refuses while any vault work runs, listed or not", () => {
    const vaults = [row("a")];
    expect(dataFolderCanExport(vaults, { exportingVaultIds: ["a"] })).toBe(false);
    expect(dataFolderCanExport(vaults, { backupJobVaultIds: ["a"] })).toBe(false);
    expect(dataFolderCanExport(vaults, { passwordChangeVaultIds: ["a"] })).toBe(false);
    expect(dataFolderCanExport(vaults, { creatingVaultIds: ["new"] })).toBe(false);
    expect(dataFolderCanExport(vaults, { importingVaultIds: ["a"] })).toBe(false);
    expect(dataFolderCanExport([row("a", "importing")])).toBe(false);
    expect(dataFolderCanExport(vaults, { queuedVaultIds: ["a"] })).toBe(false);
    expect(dataFolderCanExport(vaults, { openingVaultIds: ["a"] })).toBe(false);
  });

  it("refuses a second export", () => {
    expect(dataFolderCanExport([row("a")], { dataFolderExporting: true })).toBe(false);
  });
});

describe("dataFolderCanDeleteInUse", () => {
  it("allows closed vaults, vaults in recovery, and an empty data folder", () => {
    expect(dataFolderCanDeleteInUse([row("a"), row("b", "recovery")])).toBe(true);
    expect(dataFolderCanDeleteInUse([])).toBe(true);
  });

  it("refuses open, closing, importing, deleting, or busy vaults", () => {
    expect(dataFolderCanDeleteInUse([row("a", "open")])).toBe(false);
    expect(dataFolderCanDeleteInUse([row("a", "closing")])).toBe(false);
    expect(dataFolderCanDeleteInUse([row("a", "importing")])).toBe(false);
    expect(dataFolderCanDeleteInUse([row("a")], { deletingVaultIds: ["a"] })).toBe(false);
    expect(dataFolderCanDeleteInUse([row("a")], { deletingBackupsVaultIds: ["a"] })).toBe(false);
    expect(dataFolderCanDeleteInUse([row("a")], { dataFolderExporting: true })).toBe(false);
    expect(dataFolderCanDeleteInUse([row("a")], undefined, { fileManagerImporting: true })).toBe(
      false,
    );
    expect(dataFolderCanDeleteInUse([row("a")], undefined, { deleteQueueBusy: true })).toBe(false);
    expect(dataFolderCanDeleteInUse([row("a")], undefined, { dataFolderDeleting: true })).toBe(
      false,
    );
  });
});

describe("dataFolderExportPending", () => {
  const name = "upriv-2026-10-19-101500";

  it("needs a folder first, then an absolute one", () => {
    expect(dataFolderExportPending(null, name)).toBe("folder");
    expect(dataFolderExportPending("  ", name)).toBe("folder");
    expect(dataFolderExportPending("Downloads", name)).toBe("folder_not_absolute");
  });

  it("takes a typed or picked folder, a phone tree, and a name every system holds", () => {
    expect(dataFolderExportPending(" /media/usb ", name)).toBeNull();
    expect(dataFolderExportPending("E:\\Copies", name)).toBeNull();
    expect(
      dataFolderExportPending(
        "content://com.android.externalstorage.documents/tree/primary%3ADownload",
        name,
      ),
    ).toBeNull();
    expect(dataFolderExportPending("/media/usb", "trip/copy")).toBe("name");
    expect(dataFolderExportPending("/media/usb", "")).toBe("name");
  });
});

describe("rows during a data-folder export", () => {
  it("show every vault as exporting", () => {
    const pipeline = { dataFolderExporting: true };
    expect(resolveVaultListStatus(row("a"), pipeline)).toBe("exporting");
    expect(resolveVaultListStatus(row("b", "recovery"), pipeline)).toBe("exporting");
  });
});

describe("data-folder export errors", () => {
  it("map to their own messages", () => {
    expect(
      errorDisplayI18nKey(new RpcError(DATA_FOLDER_EXPORT_ERROR_CODES.INVALID_RECORD, "invalid")),
    ).toBe("error.data_folder_export_invalid_record");
    expect(
      errorDisplayI18nKey(new RpcError(DATA_FOLDER_EXPORT_ERROR_CODES.EXPORTING, "busy")),
    ).toBe("error.data_folder_exporting");
    expect(errorDisplayI18nKey(new RpcError(VAULT_ERROR_CODES.EXPORT_SPACE_SHORT, "space"))).toBe(
      "error.export_space_short",
    );
    expect(
      errorDisplayI18nKey(new RpcError(VAULT_ERROR_CODES.EXPORT_FILE_TOO_LARGE, "large")),
    ).toBe("error.export_file_too_large");
    expect(
      errorDisplayI18nKey(new RpcError(VAULT_ERROR_CODES.EXPORT_FOLDER_NOT_FOUND, "gone")),
    ).toBe("error.export_folder_not_found");
    expect(
      errorDisplayI18nKey(new RpcError(DATA_FOLDER_EXPORT_ERROR_CODES.NAME_TAKEN, "taken")),
    ).toBe("error.data_folder_export_name_taken");
  });
});
