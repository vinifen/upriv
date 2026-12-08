import { describe, expect, it } from "vitest";
import type { I18nParams } from "../../../i18n/types";
import {
  formatImportOutcomeToast,
  formatStoppedImportToast,
  importOutcomeToast,
} from "../importToast";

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

describe("importOutcomeToast", () => {
  it("returns null when nothing was imported or skipped", () => {
    expect(importOutcomeToast(0, 0)).toBeNull();
  });

  it("does not treat skipped binaries as imported", () => {
    expect(importOutcomeToast(0, 2)).toEqual({
      primary: "modal.file_manager.toast.import_skipped_unsupported",
      primaryCount: 2,
      extra: [],
    });
  });

  it("appends an unsupported suffix when some files imported", () => {
    expect(importOutcomeToast(3, 1)).toEqual({
      primary: "modal.file_manager.toast.imported",
      primaryCount: 3,
      extra: [
        {
          key: "modal.file_manager.toast.import_skipped_unsupported_suffix",
          count: 1,
        },
      ],
    });
  });
});

describe("formatImportOutcomeToast", () => {
  it("ends with the names core made portable, one or several", () => {
    expect(formatImportOutcomeToast(3, 1, 0, t)).toBe(
      "modal.file_manager.toast.imported 3 toast.import_renamed_one",
    );
    expect(formatImportOutcomeToast(3, 4, 1, t)).toBe(
      "modal.file_manager.toast.imported 3 modal.file_manager.toast.import_skipped_unsupported_suffix 1 toast.import_renamed 4",
    );
  });

  it("says nothing of names when none changed", () => {
    expect(formatImportOutcomeToast(2, 0, 0, t)).toBe("modal.file_manager.toast.imported 2");
    expect(formatImportOutcomeToast(0, 0, 0, t)).toBeNull();
  });
});
