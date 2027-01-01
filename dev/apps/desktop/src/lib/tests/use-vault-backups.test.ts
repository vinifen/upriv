/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BackupFolderListing, BackupService, VaultBackupEntry } from "@upriv/shared";
import { useVaultBackups, type VaultBackups } from "@upriv/shared/react";
import {
  backupEntry as entry,
  backupFolderCalls,
  backupServiceStub as serviceWith,
  defaultFolder,
  heldFolder,
  type HeldFolder,
} from "./backupStubs";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const DESK = { id: "d".repeat(32), system: "linux" } as const;

function usb(entries: VaultBackupEntry[], patch: Partial<HeldFolder["folder"]> = {}): HeldFolder {
  return heldFolder(
    { folder: "f1", path: "/mnt/usb/upriv-backups/notes", name: "", device: DESK, ...patch },
    entries,
  );
}

const ON_USB = entry("s2", { key: "f1/rotating/s2-notes.zip" });

/** Each folder asked, by key, with the stamps it answered; `null` while it did not. */
function held({ folders }: VaultBackups): Record<string, string[] | null> {
  return Object.fromEntries(
    folders.map(({ folder, listing }) => [
      folder.folder,
      listing && listing.entries.map(({ stamp }) => stamp),
    ]),
  );
}

function render(service: BackupService, initial: { vaultId?: string | null; open?: boolean } = {}) {
  return renderHook(
    ({ vaultId, open, token }: { vaultId: string | null; open: boolean; token: number }) =>
      useVaultBackups(service, vaultId, open, token),
    { initialProps: { vaultId: "vault-a" as string | null, open: true, token: 0, ...initial } },
  );
}

describe("useVaultBackups", () => {
  it("shows what each folder holds as it answers: one that hangs holds no other back", async () => {
    const slow = deferred<BackupFolderListing>();
    const calls = backupFolderCalls([usb([ON_USB]), defaultFolder([entry("s1")])]);
    const service = serviceWith({
      ...calls,
      listFolder: (id, folder) => (folder === "f1" ? slow.promise : calls.listFolder(id, folder)),
    });
    const { result } = render(service);
    await waitFor(() => expect(held(result.current)).toEqual({ f1: null, data: ["s1"] }));
    expect(result.current.folders.map(({ reading }) => reading)).toEqual([true, false]);

    await act(async () => slow.resolve(usb([ON_USB]).listing));
    expect(held(result.current)).toEqual({ f1: ["s2"], data: ["s1"] });
  });

  it("shows the folders before core can say which one is in use", async () => {
    const answer = deferred<{ folder: string; status: "ok" }>();
    const service = serviceWith({
      ...backupFolderCalls([usb([ON_USB]), defaultFolder([entry("s1")])]),
      folderInUse: () => answer.promise,
    });
    const { result } = render(service);
    await waitFor(() => expect(held(result.current)).toEqual({ f1: ["s2"], data: ["s1"] }));
    expect(result.current.inUse).toBeNull();

    await act(async () => answer.resolve({ folder: "data", status: "ok" }));
    expect(result.current.inUse).toEqual({ folder: "data", status: "ok" });
  });

  it("asks a folder nothing names a backup in only when the next one goes there", async () => {
    const other = (folder: string) => usb([], { folder, recorded: false });
    const calls = backupFolderCalls(
      [defaultFolder([entry("s1")]), other("app-1"), other("app-2")],
      { folder: "app-2" },
    );
    const listFolder = vi.fn(calls.listFolder);
    const { result } = render(serviceWith({ ...calls, listFolder }));
    await waitFor(() => expect(held(result.current)).toEqual({ data: ["s1"], "app-2": [] }));
    expect(listFolder.mock.calls.map(([, folder]) => folder)).toEqual(["data", "app-2"]);
    // Move still offers every folder of the lists.
    expect(result.current.everyFolder?.folders).toHaveLength(3);
  });

  it("keeps why one folder failed, and asks that one alone again", async () => {
    const calls = backupFolderCalls([usb([ON_USB]), defaultFolder([entry("s1")])]);
    const failure = new Error("io_error");
    let fails = true;
    const listFolder = vi.fn<BackupService["listFolder"]>(async (id, folder) => {
      if (folder === "f1" && fails) throw failure;
      return calls.listFolder(id, folder);
    });
    const { result } = render(serviceWith({ ...calls, listFolder }));
    await waitFor(() => expect(result.current.folders[0]?.error).toBe(failure));
    expect(held(result.current)).toEqual({ f1: null, data: ["s1"] });
    expect(result.current.error).toBeNull();

    fails = false;
    listFolder.mockClear();
    await act(async () => result.current.retryFolder("f1"));
    expect(held(result.current)).toEqual({ f1: ["s2"], data: ["s1"] });
    expect(result.current.folders[0].error).toBeNull();
    expect(listFolder.mock.calls.map(([, folder]) => folder)).toEqual(["f1"]);
  });

  it("takes the place and the name a folder answers with over what the lists say", async () => {
    const moved = usb([ON_USB], { name: "Old" });
    moved.listing = { ...moved.listing, path: "/mnt/new/upriv-backups/notes", name: "Travel" };
    const { result } = render(serviceWith(backupFolderCalls([moved, defaultFolder([])])));
    await waitFor(() =>
      expect(result.current.everyFolder?.folders[0]).toMatchObject({
        path: "/mnt/new/upriv-backups/notes",
        name: "Travel",
      }),
    );
  });

  it("drops what the vault before answers late", async () => {
    const first = deferred<BackupFolderListing>();
    const service = serviceWith({
      listFolder: (vaultId) =>
        vaultId === "vault-a"
          ? first.promise
          : Promise.resolve(defaultFolder([entry("from-b")]).listing),
    });
    const { result, rerender } = render(service);
    await waitFor(() => expect(result.current.folders).toHaveLength(1));
    rerender({ vaultId: "vault-b", open: true, token: 0 });
    await waitFor(() => expect(held(result.current)).toEqual({ data: ["from-b"] }));
    await act(async () => first.resolve(defaultFolder([entry("from-a")]).listing));
    expect(held(result.current)).toEqual({ data: ["from-b"] });
  });

  it("keeps what is listed on screen while it reads it again", async () => {
    let next: Promise<BackupFolderListing> = Promise.resolve(
      defaultFolder([entry("first")]).listing,
    );
    const { result, rerender } = render(serviceWith({ listFolder: () => next }));
    await waitFor(() => expect(held(result.current)).toEqual({ data: ["first"] }));

    const again = deferred<BackupFolderListing>();
    next = again.promise;
    rerender({ vaultId: "vault-a", open: true, token: 1 });
    await waitFor(() => expect(result.current.folders[0].reading).toBe(true));
    expect(held(result.current)).toEqual({ data: ["first"] });
    await act(async () => again.resolve(defaultFolder([entry("second")]).listing));
    expect(held(result.current)).toEqual({ data: ["second"] });
  });

  it("says why the folders could not be named, until they are", async () => {
    const calls = backupFolderCalls([defaultFolder([entry("s1")])]);
    const failure = new Error("vault_not_found");
    const folders = vi.fn(calls.folders).mockRejectedValueOnce(failure);
    const { result } = render(serviceWith({ ...calls, folders }));
    await waitFor(() => expect(result.current.error).toBe(failure));
    expect(result.current.everyFolder).toBeNull();

    act(() => result.current.reload());
    await waitFor(() => expect(held(result.current)).toEqual({ data: ["s1"] }));
    expect(result.current.error).toBeNull();
  });
});

describe("useVaultBackups changes", () => {
  it("pins one by one, then reads only the folders they are in again", async () => {
    const calls = backupFolderCalls([usb([ON_USB]), defaultFolder([entry("s1"), entry("s3")])]);
    const listFolder = vi.fn(calls.listFolder);
    const pin = vi.fn(async () => undefined);
    const { result } = render(serviceWith({ ...calls, listFolder, pin }));
    await waitFor(() => expect(held(result.current)).toEqual({ f1: ["s2"], data: ["s1", "s3"] }));

    listFolder.mockClear();
    const keys = [entry("s1").key, entry("s3").key];
    await act(() => result.current.pin(keys));
    expect(pin.mock.calls).toEqual(keys.map((key) => ["vault-a", key]));
    expect(listFolder.mock.calls).toEqual([["vault-a", "data"]]);
    expect(result.current.isBusy).toBe(false);
  });

  it("reads a folder again after a change that failed part way, and hands the failure over", async () => {
    const calls = backupFolderCalls([defaultFolder([entry("s1")])]);
    const listFolder = vi.fn(calls.listFolder);
    const failure = new Error("io_error");
    const renameBackup = async () => Promise.reject(failure);
    const { result } = render(serviceWith({ ...calls, listFolder, renameBackup }));
    await waitFor(() => expect(held(result.current)).toEqual({ data: ["s1"] }));

    listFolder.mockClear();
    let caught: unknown;
    await act(async () => {
      await result.current.renameBackup(entry("s1").key, "Trip").catch((err: unknown) => {
        caught = err;
      });
    });
    expect(caught).toBe(failure);
    expect(listFolder).toHaveBeenCalledOnce();
    expect(result.current.isBusy).toBe(false);
  });

  it("forgets a folder and names them all again", async () => {
    let folders = [usb([ON_USB]), defaultFolder([entry("s1")])];
    const forgetFolder = vi.fn(async () => {
      folders = [defaultFolder([entry("s1")])];
    });
    const service = serviceWith({
      folders: () => backupFolderCalls(folders).folders("vault-a"),
      listFolder: (id, folder) => backupFolderCalls(folders).listFolder(id, folder),
      forgetFolder,
    });
    const { result } = render(service);
    await waitFor(() => expect(held(result.current)).toEqual({ f1: ["s2"], data: ["s1"] }));

    await act(() => result.current.forgetFolder("f1"));
    expect(forgetFolder).toHaveBeenCalledWith("vault-a", "f1");
    expect(held(result.current)).toEqual({ data: ["s1"] });
  });

  it("is no longer busy when the window closes during a change, and drops its failure", async () => {
    const hang = deferred<void>();
    const { result, rerender } = render(serviceWith({ pin: () => hang.promise }));
    await waitFor(() => expect(result.current.folders).toHaveLength(1));

    let pinned: Promise<void> | undefined;
    act(() => {
      pinned = result.current.pin(["data/rotating/a.zip"]);
    });
    expect(result.current.isBusy).toBe(true);
    rerender({ vaultId: null, open: false, token: 0 });
    expect(result.current.isBusy).toBe(false);
    expect(result.current.folders).toEqual([]);

    hang.reject(new Error("io_error"));
    await act(async () => expect(pinned).resolves.toBeUndefined());
    expect(result.current.isBusy).toBe(false);
  });
});
