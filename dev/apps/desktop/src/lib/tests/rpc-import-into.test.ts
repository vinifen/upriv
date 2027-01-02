import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => ({ desktopInvokeRaw: vi.fn() }));
vi.mock("@/lib/invoke", () => invoke);

import { rpcVaultImportInto } from "@/lib/rpc";
import { desktopVaultService } from "@/platform/desktop/services/vaultService";

const input = {
  password: "secret",
  items: [
    { path: "/home/a/Photos", name: "Photos", kind: "folder" as const },
    { path: "/home/a/trip.pdf", name: "trip.pdf", kind: "file" as const },
  ],
  leaveOut: true,
  backup: false,
};

beforeEach(() => invoke.desktopInvokeRaw.mockReset());

describe("rpcVaultImportInto", () => {
  it("sends the window's choice as one job, and reads where the items landed", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue({
      names: ["Photos_2", "trip.pdf"],
      imported: 4,
      leftOut: 1,
      unreadable: { count: 0, items: [] },
      stopped: false,
      close: { backupFailed: false },
    });
    const result = await rpcVaultImportInto("notes", input, "job-7");
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledWith("vault_import_into", {
      id: "notes",
      password: "secret",
      items: [{ path: "/home/a/Photos" }, { path: "/home/a/trip.pdf" }],
      leaveOut: true,
      backup: false,
      job: "job-7",
    });
    expect(result).toMatchObject({
      names: ["Photos_2", "trip.pdf"],
      imported: 4,
      leftOut: 1,
      stopped: false,
    });
  });

  it("refuses an answer that is not one", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue("done");
    await expect(rpcVaultImportInto("notes", input, "job-7")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});

describe("the import's pickers", () => {
  it("lists every file picked, each under its own name", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue(["/home/a/trip.pdf", "C:\\Users\\a\\b.pdf"]);
    await expect(desktopVaultService.pickImportItems("file", "Import files")).resolves.toEqual([
      { path: "/home/a/trip.pdf", name: "trip.pdf", kind: "file" },
      { path: "C:\\Users\\a\\b.pdf", name: "b.pdf", kind: "file" },
    ]);
    // They are read, never overwritten: the shell authorizes nothing.
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledExactlyOnceWith("pick_file", {
      multiple: true,
      title: "Import files",
    });
  });

  it("lists a picked folder, and nothing when the person goes back", async () => {
    invoke.desktopInvokeRaw.mockResolvedValueOnce("/home/a/Photos").mockResolvedValue(null);
    await expect(desktopVaultService.pickImportItems("folder", "Import folder")).resolves.toEqual([
      { path: "/home/a/Photos", name: "Photos", kind: "folder" },
    ]);
    await expect(desktopVaultService.pickImportItems("folder", "")).resolves.toEqual([]);
    await expect(desktopVaultService.pickImportItems("file", "")).resolves.toEqual([]);
  });

  it("refuses an answer that is not a list of paths", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue("/home/a/trip.pdf");
    await expect(desktopVaultService.pickImportItems("file", "")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});
