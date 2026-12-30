import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => ({ desktopInvokeRaw: vi.fn() }));
vi.mock("@/lib/invoke", () => invoke);

import { rpcDataFolderApply, rpcDataFolderReturned } from "@/lib/rpc";

const request = { changes: { groups: {} }, initialSettings: { locale: "en" } };

beforeEach(() => invoke.desktopInvokeRaw.mockReset());

describe("the data folder calls", () => {
  it("names the choice to open only when the person asked for one", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue({
      rootPath: "/usb/Upriv",
      source: "row",
      switched: true,
      firstAway: null,
      ended: [],
    });
    await rpcDataFolderApply(request);
    expect(invoke.desktopInvokeRaw).toHaveBeenLastCalledWith("data_folder_apply", request);
    await rpcDataFolderApply({ ...request, open: 2 });
    expect(invoke.desktopInvokeRaw).toHaveBeenLastCalledWith("data_folder_apply", {
      ...request,
      open: 2,
    });
  });

  it("reads a data folder that came back", async () => {
    const choice = { kind: "row", number: 1, name: "USB" };
    invoke.desktopInvokeRaw.mockResolvedValue({ choice, waiting: true });
    await expect(rpcDataFolderReturned()).resolves.toEqual({ choice, waiting: true });
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledWith("data_folder_returned");
  });
});
