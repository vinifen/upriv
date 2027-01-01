import { describe, expect, it } from "vitest";
import type { I18nParams } from "../../../i18n/types";
import { closeToast } from "../closeToast";
import { parseCloseVaultOutcome } from "../VaultLifecycleService";

const t = (key: string, params?: I18nParams) =>
  params ? `${key} ${Object.values(params).join(" ")}` : key;

function toast(answer: Record<string, unknown>, inCloseAll = false) {
  return closeToast("Notes", parseCloseVaultOutcome(answer), t, { inCloseAll });
}

const SWITCHED = {
  list: "backup_folder",
  vault: "notes",
  to: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
};

describe("closeToast", () => {
  it("says nothing after an ordinary close", () => {
    expect(toast({})).toBeNull();
    expect(toast({ backupFolder: "/mnt/usb", plain: { saved: 4, removed: 9 } })).toBeNull();
  });

  it("says one thing about the backup, the most important first", () => {
    const every = {
      persistenceSkipped: "too_new",
      backupFailed: true,
      backupFailure: "permission",
      backupStopped: true,
      backupKept: 1,
      backupSwitched: SWITCHED,
      backupReason: "first",
    };
    const said: (string | undefined)[] = [];
    const answer: Record<string, unknown> = { ...every };
    for (const field of Object.keys(every)) {
      if (field !== "backupFailure") said.push(toast(answer)?.message.split(" ")[0]);
      delete answer[field];
    }
    expect(said).toEqual([
      "toast.lock_skipped_records.too_new",
      "toast.backup_on_lock_failed.permission",
      "toast.lock_backup_stopped",
      "toast.backup_on_lock.kept_lost_data",
      "folder_list.switch.backup_folder_back",
      "toast.backup_on_lock.first",
    ]);
  });

  it("never hides files left in the folder behind the backup, or the backup behind them", () => {
    for (const [plain, line] of [
      [{ kept: 2 }, "plain.close.kept Notes 2"],
      [{ folderMissing: true }, "plain.close.missing Notes"],
      [{ held: 3 }, "plain.close.held Notes 3"],
    ] as const) {
      expect(toast({ plain })?.message).toBe(line);
      expect(toast({ plain, backupFailed: true, backupFailure: "disk_full" })?.message).toBe(
        `${line} toast.backup_on_lock_failed.disk_full Notes`,
      );
      // Why unchanged files got a backup is no news beside it.
      expect(toast({ plain, backupReason: "first" })?.message).toBe(line);
    }
  });

  it("leaves to a Close all what it reports itself, and still tells lost data", () => {
    expect(toast({ backupSwitched: SWITCHED, backupReason: "moved" }, true)).toBeNull();
    expect(toast({ backupReason: "first" }, true)).toBeNull();
    expect(toast({ backupSwitched: SWITCHED, backupKept: 1 }, true)?.message).toBe(
      "toast.backup_on_lock.kept_lost_data Notes",
    );
  });

  it("names the folder a backup moved to as the app shows it", () => {
    const outcome = parseCloseVaultOutcome({ backupReason: "moved", backupFolder: "/tree/usb" });
    const shownPath = (path: string) => path.replace("/tree/", "");
    expect(closeToast("Notes", outcome, t, { inCloseAll: false, shownPath })?.message).toBe(
      "toast.backup_on_lock.moved Notes usb",
    );
  });

  it("says a backup was kept before outside changes when nothing else happened", () => {
    expect(toast({ plain: { backupPinned: true } })).toEqual({ message: "plain.close.pinned" });
    expect(toast({ plain: { backupPinned: true, held: 1 } })?.message).toBe(
      "plain.close.held_one Notes",
    );
  });
});
