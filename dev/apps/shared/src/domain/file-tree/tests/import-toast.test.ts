import { describe, expect, it } from "vitest";
import type { I18nParams } from "../../../i18n/types";
import { formatImportOutcomeToast, formatStoppedImportToast } from "../importToast";

const t = (key: string, params?: I18nParams) =>
  params ? `${key} ${Object.values(params).join(" ")}` : key;

describe("formatStoppedImportToast", () => {
  it("says the batch stopped, with what got in and what did not", () => {
    expect(formatStoppedImportToast(3, 0, 0, t)).toBe("modal.file_manager.toast.import_stopped 3");
    expect(formatStoppedImportToast(3, 1, 0, t)).toBe(
      "modal.file_manager.toast.import_stopped 3 toast.import_not_in_one",
    );
    expect(formatStoppedImportToast(3, 5, 0, t)).toBe(
      "modal.file_manager.toast.import_stopped 3 toast.import_not_in 5",
    );
  });

  it("ends with the names core made portable", () => {
    expect(formatStoppedImportToast(3, 1, 2, t)).toBe(
      "modal.file_manager.toast.import_stopped 3 toast.import_not_in_one toast.import_renamed 2",
    );
  });
});

describe("formatImportOutcomeToast", () => {
  it("ends with the names core made portable, one or several", () => {
    expect(formatImportOutcomeToast(3, 1, t)).toBe(
      "modal.file_manager.toast.imported 3 toast.import_renamed_one",
    );
    expect(formatImportOutcomeToast(3, 4, t)).toBe(
      "modal.file_manager.toast.imported 3 toast.import_renamed 4",
    );
  });

  it("says nothing of names when none changed", () => {
    expect(formatImportOutcomeToast(2, 0, t)).toBe("modal.file_manager.toast.imported 2");
    expect(formatImportOutcomeToast(0, 0, t)).toBeNull();
  });
});
