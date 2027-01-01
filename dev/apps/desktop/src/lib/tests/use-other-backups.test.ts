/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BackupService, VaultBackupListing } from "@upriv/shared";
import { useOtherBackups } from "@upriv/shared/react";
import { backupEntry, dataFolderListing } from "./backupStubs";

const USB = "/media/usb/upriv-backups/notes";

const LISTING: VaultBackupListing = {
  sections: [
    ...dataFolderListing([backupEntry("20260101000000")]).sections,
    {
      folder: "f1",
      kind: "in_use",
      path: USB,
      device: { id: "desk", system: "linux" },
      status: "ok",
      entries: [
        backupEntry("20260102000000"),
        backupEntry("20260103000000", { onRecord: false }),
        backupEntry("20260104000000", { onRecord: false }),
      ],
      deleting: [],
      tooNewCount: 0,
      unreadableCount: 0,
    },
  ],
};

describe("useOtherBackups", () => {
  it("opens no backup until the new name is another folder's, and starts with them left", async () => {
    const listBackups = vi.fn<BackupService["listBackups"]>(async () => LISTING);
    const service = { listBackups };
    const initialProps: { name: string | null } = { name: null };
    const { result, rerender } = renderHook(
      ({ name }) => useOtherBackups(service, "notes", "desk", name),
      { initialProps },
    );
    rerender({ name: "NOTES" });
    expect(listBackups).not.toHaveBeenCalled();

    rerender({ name: "Work" });
    await waitFor(() => expect(result.current.folders).toEqual([{ folder: USB, count: 2 }]));
    expect(result.current.taken).toBe(false);
    act(() => result.current.setTaken(true));
    rerender({ name: "Work 2" });
    expect(result.current.taken).toBe(true);
    expect(listBackups).toHaveBeenCalledOnce();

    rerender({ name: "Notes" });
    expect(result.current).toMatchObject({ folders: [], taken: false });
  });

  it("says nothing of a listing that failed", async () => {
    const service = { listBackups: vi.fn(async () => Promise.reject(new Error("io_error"))) };
    const { result } = renderHook(() => useOtherBackups(service, "notes", "desk", "Work"));
    await waitFor(() => expect(service.listBackups).toHaveBeenCalled());
    expect(result.current.folders).toEqual([]);
  });
});
