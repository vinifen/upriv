import { describe, expect, it } from "vitest";
import {
  backupCloseFailureToastKey,
  closeBackupReasonToastKey,
  parseCloseVaultOutcome,
  persistenceSkippedToastKey,
} from "../VaultLifecycleService";

describe("parseCloseVaultOutcome", () => {
  it("reads why unchanged files got a zip, and where it went", () => {
    expect(
      parseCloseVaultOutcome({
        backupFailed: false,
        backupFailure: null,
        backupSwitched: {
          list: "backup_folder",
          vault: "notes",
          to: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
          skipped: null,
        },
        backupReason: "moved",
        backupFolder: "/mnt/usb/upriv-backups/notes",
        backupKept: 1,
        plain: null,
        outsideBackups: true,
        persistenceSkipped: null,
      }),
    ).toEqual({
      backupFailed: false,
      backupFailure: null,
      backupSwitched: {
        list: "backup_folder",
        vault: "notes",
        to: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
        skipped: null,
      },
      backupReason: "moved",
      backupFolder: "/mnt/usb/upriv-backups/notes",
      backupKept: 1,
      plain: null,
      outsideBackups: true,
      persistenceSkipped: null,
    });
  });

  it("reads a close that left the records as they were", () => {
    expect(parseCloseVaultOutcome({ outsideBackups: null }).outsideBackups).toBeNull();
    expect(parseCloseVaultOutcome({ outsideBackups: false }).outsideBackups).toBe(false);
    expect(parseCloseVaultOutcome({ persistenceSkipped: "too_new" }).persistenceSkipped).toBe(
      "too_new",
    );
    expect(parseCloseVaultOutcome({ persistenceSkipped: "io_error" }).persistenceSkipped).toBe(
      "io_error",
    );
    expect(parseCloseVaultOutcome({ persistenceSkipped: "other" }).persistenceSkipped).toBeNull();
  });

  it("reads a failed backup with an unknown reason as other, and drops what it does not know", () => {
    const outcome = parseCloseVaultOutcome({
      backupFailed: true,
      backupFailure: "melted",
      backupReason: "because",
      backupFolder: 7,
      backupKept: -2,
    });
    expect(outcome.backupFailure).toBe("other");
    expect(outcome.backupReason).toBeNull();
    expect(outcome.backupFolder).toBeNull();
    expect(outcome.backupKept).toBe(0);
    expect(parseCloseVaultOutcome({ backupKept: 1.5 }).backupKept).toBe(0);
  });

  it("reads anything that is not an answer as a close with nothing to report", () => {
    for (const raw of [null, undefined, "closed", 3]) {
      expect(parseCloseVaultOutcome(raw)).toEqual({
        backupFailed: false,
        backupFailure: null,
        backupSwitched: null,
        backupReason: null,
        backupFolder: null,
        backupKept: 0,
        plain: null,
        outsideBackups: null,
        persistenceSkipped: null,
      });
    }
  });
});

describe("close backup toasts", () => {
  it("names a toast for each reason and each failure", () => {
    expect(closeBackupReasonToastKey("rewritten")).toBe("toast.backup_on_lock.rewritten");
    expect(closeBackupReasonToastKey("missing")).toBe("toast.backup_on_lock.missing");
    expect(closeBackupReasonToastKey("incomplete")).toBe("toast.backup_on_lock.incomplete");
    expect(closeBackupReasonToastKey("first")).toBe("toast.backup_on_lock.first");
    expect(backupCloseFailureToastKey(null)).toBe("toast.backup_on_lock_failed");
    expect(backupCloseFailureToastKey("disk_full")).toBe("toast.backup_on_lock_failed.disk_full");
    expect(persistenceSkippedToastKey("too_new")).toBe("toast.lock_skipped_records.too_new");
    expect(persistenceSkippedToastKey("io_error")).toBe("toast.lock_skipped_records.unreadable");
  });
});
