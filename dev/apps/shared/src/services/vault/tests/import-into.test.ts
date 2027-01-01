import { describe, expect, it } from "vitest";
import type { I18nKey } from "../../../i18n/catalog";
import type { I18nParams } from "../../../i18n/types";
import { importedIntoText, parseImportedInto } from "../importInto";

/** A translation that shows the key and its parameters, so a test reads what was said. */
function t(key: I18nKey, params?: I18nParams): string {
  return params ? `${key}${JSON.stringify(params)}` : key;
}

describe("parseImportedInto", () => {
  it("reads where it landed, what came in, what was left out, and its close", () => {
    const result = parseImportedInto({
      name: "Photos_2",
      imported: 12,
      leftOut: 1,
      unreadable: { count: 2, items: [{ path: "Photos/a.jpg", reason: "permission" }] },
      stopped: false,
      storageReset: "saved",
      close: { backupFailed: true, backupFailure: "disk_full" },
    });
    expect(result).toMatchObject({
      name: "Photos_2",
      imported: 12,
      leftOut: 1,
      unreadable: { count: 2, items: [{ path: "Photos/a.jpg", reason: "permission" }] },
      stopped: false,
      storageReset: "saved",
      close: { backupFailed: true, backupFailure: "disk_full", backupSwitched: null },
    });
  });

  it("reads anything missing or odd as nothing to report", () => {
    expect(parseImportedInto({ name: 3, imported: -4, storageReset: "maybe" })).toMatchObject({
      name: "",
      imported: 0,
      leftOut: 0,
      unreadable: { count: 0, items: [] },
      stopped: false,
      storageReset: null,
      close: { backupFailed: false, backupSwitched: null },
    });
    expect(parseImportedInto(null).imported).toBe(0);
  });
});

describe("importedIntoText", () => {
  const whole = parseImportedInto({ name: "Photos", imported: 3 });

  it("names where it landed and how many files came in", () => {
    expect(importedIntoText(whole, "Notes", t)).toBe(
      'toast.import_into_done{"name":"Notes","landed":"Photos","count":"3"}',
    );
    expect(importedIntoText({ ...whole, imported: 1 }, "Notes", t)).toBe(
      'toast.import_into_done_one{"name":"Notes","landed":"Photos"}',
    );
  });

  it("counts every item left out, the walk's and the copy's", () => {
    const leftOut = parseImportedInto({
      name: "Photos",
      imported: 3,
      leftOut: 1,
      unreadable: { count: 2, items: [] },
    });
    expect(importedIntoText(leftOut, "Notes", t)).toContain(
      'toast.import_into_left_out{"count":"3"}',
    );
  });

  it("ends with how many names core made portable", () => {
    const renamed = parseImportedInto({ name: "Photos", imported: 3, leftOut: 1, renamed: 2 });
    expect(renamed.renamed).toBe(2);
    expect(importedIntoText(renamed, "Notes", t)).toBe(
      'toast.import_into_done{"name":"Notes","landed":"Photos","count":"3"} toast.import_into_left_out_one toast.import_renamed{"count":"2"}',
    );
    expect(parseImportedInto({ renamed: "2" }).renamed).toBe(0);
    const changed = parseImportedInto({ name: "Photos", imported: 3, changed: 2 });
    expect(importedIntoText(changed, "Notes", t)).toBe(
      'toast.import_into_done{"name":"Notes","landed":"Photos","count":"3"} toast.import_changed{"count":"2"}',
    );
  });

  it("says a stop kept what got in, or that nothing did", () => {
    const stopped = parseImportedInto({ name: "Photos", imported: 2, stopped: true });
    expect(importedIntoText(stopped, "Notes", t)).toBe(
      'toast.import_into_stopped{"name":"Notes","landed":"Photos"}',
    );
    expect(importedIntoText({ ...stopped, imported: 0 }, "Notes", t)).toBe(
      'toast.import_into_stopped_nothing{"name":"Notes"}',
    );
  });

  it("counts the files a stop kept out and those it failed to read", () => {
    const stopped = parseImportedInto({
      name: "Photos",
      imported: 2,
      stopped: true,
      notReached: 6,
      unreadable: { count: 1, items: [{ path: "Photos/a.jpg", reason: "permission" }] },
    });
    expect(stopped.notReached).toBe(6);
    expect(importedIntoText(stopped, "Notes", t)).toBe(
      'toast.import_into_stopped{"name":"Notes","landed":"Photos"} toast.import_not_in{"count":"7"}',
    );
  });

  it("adds what its close and its unlock add", () => {
    const failed = parseImportedInto({
      name: "Photos",
      imported: 3,
      storageReset: "unsaved",
      close: { backupFailed: true, backupFailure: "permission" },
    });
    const text = importedIntoText(failed, "Notes", t);
    expect(text).toContain('toast.backup_on_lock_failed.permission{"name":"Notes"}');
    expect(text).toContain("toast.import_into_storage_reset.unsaved");

    const kept = parseImportedInto({
      name: "Photos",
      imported: 3,
      close: { backupFailed: false, backupKept: 1 },
    });
    expect(importedIntoText(kept, "Notes", t)).toContain(
      'toast.backup_on_lock.kept_lost_data{"name":"Notes"}',
    );

    const elsewhere = parseImportedInto({
      name: "Photos",
      imported: 3,
      close: {
        backupSwitched: {
          list: "backup_folder",
          vault: "notes",
          to: { kind: "fixed", choice: "default" },
          skipped: {
            choice: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
            reason: "missing",
          },
        },
      },
    });
    expect(importedIntoText(elsewhere, "Notes", t)).toContain(
      'folder_list.switch.backup_folder_away{"vaults":"Notes"',
    );
  });
});
