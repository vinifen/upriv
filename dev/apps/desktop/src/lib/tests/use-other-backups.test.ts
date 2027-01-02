/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useOtherBackups } from "@upriv/shared/react";
import { backupEntry, backupFolderCalls, defaultFolder, heldFolder } from "./backupStubs";

const USB = "/media/usb/upriv-backups/notes";

const HELD = [
  heldFolder({ folder: "f1", path: USB, name: "", device: { id: "desk", system: "linux" } }, [
    backupEntry("20260102000000"),
    backupEntry("20260103000000", { onRecord: false }),
    backupEntry("20260104000000", { onRecord: false }),
  ]),
  defaultFolder([backupEntry("20260101000000")]),
];

describe("useOtherBackups", () => {
  it("opens no backup until the new name is another folder's, and starts with them left", async () => {
    const calls = backupFolderCalls(HELD);
    const folders = vi.fn(calls.folders);
    const service = { ...calls, folders };
    const initialProps: { name: string | null } = { name: null };
    const { result, rerender } = renderHook(
      ({ name }) => useOtherBackups(service, "notes", "desk", name),
      { initialProps },
    );
    rerender({ name: "NOTES" });
    expect(folders).not.toHaveBeenCalled();

    rerender({ name: "Work" });
    await waitFor(() => expect(result.current.folders).toEqual([{ folder: USB, count: 2 }]));
    expect(result.current.taken).toBe(false);
    act(() => result.current.setTaken(true));
    rerender({ name: "Work 2" });
    expect(result.current.taken).toBe(true);
    expect(folders).toHaveBeenCalledOnce();

    rerender({ name: "Notes" });
    expect(result.current).toMatchObject({ folders: [], taken: false });
  });

  it("says nothing of folders that failed", async () => {
    const folders = vi.fn(async () => Promise.reject(new Error("io_error")));
    const service = { ...backupFolderCalls(HELD), folders };
    const { result } = renderHook(() => useOtherBackups(service, "notes", "desk", "Work"));
    await waitFor(() => expect(folders).toHaveBeenCalled());
    expect(result.current.folders).toEqual([]);
  });
});
