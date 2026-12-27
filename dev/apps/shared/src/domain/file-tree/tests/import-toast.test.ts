import { describe, expect, it } from "vitest";
import type { I18nParams } from "../../../i18n/types";
import { formatImportOutcomeToast, formatStoppedImportToast, importToastMs } from "../importToast";

const t = (key: string, params?: I18nParams) =>
  params ? `${key} ${Object.values(params).join(" ")}` : key;

const notes = (renamed = 0, changed = 0) => ({ renamed, changed });

describe("formatStoppedImportToast", () => {
  it("says the batch stopped, with what got in and what did not", () => {
    expect(formatStoppedImportToast(3, 0, notes(), t)).toBe(
      "modal.file_manager.toast.import_stopped 3",
    );
    expect(formatStoppedImportToast(3, 1, notes(), t)).toBe(
      "modal.file_manager.toast.import_stopped 3 toast.import_not_in_one",
    );
    expect(formatStoppedImportToast(3, 5, notes(), t)).toBe(
      "modal.file_manager.toast.import_stopped 3 toast.import_not_in 5",
    );
  });

  it("ends with the names core made portable", () => {
    expect(formatStoppedImportToast(3, 1, notes(2), t)).toBe(
      "modal.file_manager.toast.import_stopped 3 toast.import_not_in_one toast.import_renamed 2",
    );
  });
});

describe("formatImportOutcomeToast", () => {
  it("ends with the names core made portable, one or several", () => {
    expect(formatImportOutcomeToast(3, notes(1), t)).toBe(
      "modal.file_manager.toast.imported 3 toast.import_renamed_one",
    );
    expect(formatImportOutcomeToast(3, notes(4), t)).toBe(
      "modal.file_manager.toast.imported 3 toast.import_renamed 4",
    );
  });

  it("tells the files that changed while they were read, after the names", () => {
    expect(formatImportOutcomeToast(3, notes(0, 1), t)).toBe(
      "modal.file_manager.toast.imported 3 toast.import_changed_one",
    );
    expect(formatImportOutcomeToast(3, notes(1, 2), t)).toBe(
      "modal.file_manager.toast.imported 3 toast.import_renamed_one toast.import_changed 2",
    );
    expect(formatStoppedImportToast(3, 0, notes(0, 2), t)).toBe(
      "modal.file_manager.toast.import_stopped 3 toast.import_changed 2",
    );
  });

  it("stays longer with something to know of the files", () => {
    expect(importToastMs(notes())).toBeUndefined();
    expect(importToastMs(notes(1))).toBe(8000);
    expect(importToastMs(notes(0, 1))).toBe(8000);
  });

  it("says nothing of names when none changed", () => {
    expect(formatImportOutcomeToast(2, notes(), t)).toBe("modal.file_manager.toast.imported 2");
    expect(formatImportOutcomeToast(0, notes(), t)).toBeNull();
  });
});
