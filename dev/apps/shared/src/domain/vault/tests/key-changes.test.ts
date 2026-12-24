import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  kdfChangeToast,
  parseBlobsUpdate,
  parseKdfChangeResult,
  parsePasswordChangeFinishResult,
  parsePasswordChangeResult,
  parseVaultKeyStatus,
  passwordChangeSpaceShort,
  passwordChangeUnreadFile,
  passwordChangeToast,
  type PasswordChangeResult,
} from "..";

function changed(patch: Partial<PasswordChangeResult> = {}): PasswordChangeResult {
  return {
    backup: "20261117120000-notes.zip",
    backupSkipped: null,
    unreadable: 0,
    keyCopies: "done",
    ...patch,
  };
}

/** Each text as its key and params, so a toast reads as the list of what it says. */
const tr = (key: string, params?: Record<string, string>) =>
  params ? `${key}(${Object.values(params).join(",")})` : key;

describe("passwordChangeToast", () => {
  it("says the change is made and the backup it wrote is kept", () => {
    expect(passwordChangeToast("change", changed(), "Notes", tr)).toBe(
      "toast.password_changed(Notes) vault.change_password.backup_kept",
    );
  });

  it("names why no backup was written, and says nothing when the switch was off", () => {
    const skipped = (backupSkipped: PasswordChangeResult["backupSkipped"]) =>
      passwordChangeToast("change", changed({ backup: null, backupSkipped }), "Notes", tr);
    expect(skipped("no_room")).toBe(
      "toast.password_changed(Notes) vault.change_password.backup_skipped.no_room",
    );
    expect(skipped("stopped")).toBe(
      "toast.password_changed(Notes) vault.change_password.backup_skipped.stopped",
    );
    expect(skipped("off")).toBe("toast.password_changed(Notes)");
  });

  it("counts the files with unreadable parts, and says when key copies wait", () => {
    const result = changed({ unreadable: 3, keyCopies: "waiting" });
    expect(passwordChangeToast("change", result, "Notes", tr)).toBe(
      "toast.password_changed(Notes) toast.key_copies_waiting(Notes) " +
        "vault.change_password.backup_kept vault.change_password.unreadable_count(3)",
    );
  });

  it("says nothing of a backup after Finish", () => {
    const result = { unreadable: 0, keyCopies: "done" } as const;
    expect(passwordChangeToast("finish", result, "Notes", tr)).toBe(
      "toast.password_change_finished(Notes)",
    );
  });

  it("says a stop left the password, or the waiting files, as they were", () => {
    expect(passwordChangeToast("change", null, "Notes", tr)).toBe(
      "toast.password_change_stopped(Notes)",
    );
    expect(passwordChangeToast("finish", null, "Notes", tr)).toBe(
      "vault.change_password.finish_stopped",
    );
  });
});

describe("kdfChangeToast", () => {
  it("says the change is made, what waits, which backups are weaker, or that it stopped", () => {
    expect(kdfChangeToast({ keyCopies: "done", weakerUnlockBackups: 0 }, "Notes", tr)).toBe(
      "toast.kdf_changed(Notes)",
    );
    expect(kdfChangeToast({ keyCopies: "waiting", weakerUnlockBackups: 2 }, "Notes", tr)).toBe(
      "toast.kdf_changed(Notes) toast.key_copies_waiting(Notes) toast.kdf_older_backups(2)",
    );
    expect(kdfChangeToast(null, "Notes", tr)).toBe("toast.kdf_change_stopped(Notes)");
  });
});

describe("key change results", () => {
  it("reads a password change result and keeps unknown values out", () => {
    expect(
      parsePasswordChangeResult({
        backup: "a.zip",
        backupSkipped: "later",
        unreadable: -1,
        keyCopies: "waiting",
      }),
    ).toEqual({ backup: "a.zip", backupSkipped: null, unreadable: 0, keyCopies: "waiting" });
    expect(parsePasswordChangeResult({ backupSkipped: "stopped" }).backupSkipped).toBe("stopped");
    expect(parsePasswordChangeResult(null)).toEqual({
      backup: null,
      backupSkipped: null,
      unreadable: 0,
      keyCopies: "done",
    });
  });

  it("reads Finish and Unlock effort results", () => {
    expect(parsePasswordChangeFinishResult({ unreadable: 2, keyCopies: "done" })).toEqual({
      unreadable: 2,
      keyCopies: "done",
    });
    expect(parseKdfChangeResult({ keyCopies: "waiting", weakerUnlockBackups: 3 })).toEqual({
      keyCopies: "waiting",
      weakerUnlockBackups: 3,
    });
    expect(parseKdfChangeResult({ keyCopies: "waiting" })).toEqual({
      keyCopies: "waiting",
      weakerUnlockBackups: 0,
    });
  });

  it("reads where the pass after an open left the key copies, the sizes, and the checks", () => {
    expect(parseBlobsUpdate({ keyCopies: "done", sizes: "waiting", checks: "waiting" })).toEqual({
      keyCopies: "done",
      sizes: "waiting",
      checks: "waiting",
    });
    const done = { keyCopies: "done", sizes: "done", checks: "done" };
    expect(parseBlobsUpdate({ keyCopies: "soon", checks: "later" })).toEqual(done);
    expect(parseBlobsUpdate(null)).toEqual(done);
  });

  it("reads the key status of an open vault only", () => {
    expect(parseVaultKeyStatus({ open: false })).toBeNull();
    expect(
      parseVaultKeyStatus({
        open: true,
        filesWaiting: 4,
        keyCopiesDue: true,
        keyCopiesUpdating: false,
      }),
    ).toEqual({ filesWaiting: 4, keyCopiesDue: true, keyCopiesUpdating: false });
  });

  it("reads the file the disk could not read, and nothing from other errors", () => {
    const unread = new RpcError("password_change_file_unread", "unread", { path: "docs/a.txt" });
    expect(passwordChangeUnreadFile(unread)).toBe("docs/a.txt");
    expect(passwordChangeUnreadFile(new RpcError("wrong_password", "no"))).toBeNull();
  });

  it("reads the sizes of a refusal for lack of room, and nothing from other errors", () => {
    const short = new RpcError("password_change_space_short", "short", {
      needed: 300,
      available: 100,
    });
    expect(passwordChangeSpaceShort(short)).toEqual({ needed: 300, available: 100 });
    expect(passwordChangeSpaceShort(new RpcError("wrong_password", "no"))).toBeNull();
    expect(passwordChangeSpaceShort(new Error("other"))).toBeNull();
  });
});
