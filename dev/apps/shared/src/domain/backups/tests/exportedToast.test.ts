import { describe, expect, it } from "vitest";
import { backupExportedToast } from "..";
import type { I18nParams } from "../../../i18n/types";

const t = (key: string, params?: I18nParams) =>
  params ? `${key} ${Object.values(params).join(" ")}` : key;

describe("backupExportedToast", () => {
  const written = { path: "/media/usb/Trip-backup.zip", size: 10, partsDamaged: 0 };

  it("names the file", () => {
    expect(backupExportedToast(written, t)).toEqual({
      message: "toast.backup_export_saved Trip-backup.zip",
    });
  });

  it("counts the damaged parts that went in as they were, and stays longer", () => {
    const saved = "toast.backup_export_saved Trip-backup.zip";
    expect(backupExportedToast({ ...written, partsDamaged: 1 }, t)).toEqual({
      message: `${saved} toast.backup_export_damaged_one`,
      durationMs: 8000,
    });
    expect(backupExportedToast({ ...written, partsDamaged: 3 }, t).message).toBe(
      `${saved} toast.backup_export_damaged 3`,
    );
  });
});
