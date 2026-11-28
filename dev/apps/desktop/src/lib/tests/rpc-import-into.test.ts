import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => ({ desktopInvokeRaw: vi.fn() }));
vi.mock("@/lib/invoke", () => invoke);

import { rpcVaultImportInto } from "@/lib/rpc";

const input = { password: "secret", source: "/home/a/Photos", leaveOut: true, backup: false };

beforeEach(() => invoke.desktopInvokeRaw.mockReset());

describe("rpcVaultImportInto", () => {
  it("sends the window's choice as one job, and reads where it landed", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue({
      name: "Photos_2",
      imported: 4,
      leftOut: 1,
      unreadable: { count: 0, items: [] },
      stopped: false,
      close: { backupFailed: false },
    });
    const result = await rpcVaultImportInto("notes", input, "job-7");
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledWith("vault_import_into", {
      id: "notes",
      ...input,
      job: "job-7",
    });
    expect(result).toMatchObject({ name: "Photos_2", imported: 4, leftOut: 1, stopped: false });
  });

  it("refuses an answer that is not one", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue("done");
    await expect(rpcVaultImportInto("notes", input, "job-7")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});
