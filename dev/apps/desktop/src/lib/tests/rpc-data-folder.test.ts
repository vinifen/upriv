import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => ({ desktopInvokeRaw: vi.fn() }));
vi.mock("@/lib/invoke", () => invoke);

import {
  createDefaultAppSettings,
  type AppBackupChoice,
  type DeviceGroup,
  type VaultSettings,
} from "@upriv/shared";
import {
  rpcAppSettingsSave,
  rpcDataFolderApply,
  rpcDataFolderGiveUp,
  rpcDataFolderReturned,
  rpcVaultSettingsSave,
} from "@/lib/rpc";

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
      unchangedNames: [{ path: "/usb", reason: "no_permission" }],
    });
    await expect(rpcDataFolderApply(request)).resolves.toMatchObject({
      unchangedNames: [{ path: "/usb", reason: "no_permission" }],
    });
    expect(invoke.desktopInvokeRaw).toHaveBeenLastCalledWith("data_folder_apply", request);
    await rpcDataFolderApply({ ...request, open: 2 });
    expect(invoke.desktopInvokeRaw).toHaveBeenLastCalledWith("data_folder_apply", {
      ...request,
      open: 2,
    });
  });

  it("reads a data folder that came back", async () => {
    const choice = { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" };
    invoke.desktopInvokeRaw.mockResolvedValue({ choice, waiting: true });
    await expect(rpcDataFolderReturned()).resolves.toEqual({ choice, waiting: true });
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledWith("data_folder_returned");
  });

  it("reads what giving a data folder up left", async () => {
    const choice = { kind: "fixed", choice: "default" };
    invoke.desktopInvokeRaw.mockResolvedValue({ choice, ended: ["Notes"] });
    await expect(rpcDataFolderGiveUp()).resolves.toEqual({ choice, ended: ["Notes"] });
    expect(invoke.desktopInvokeRaw).toHaveBeenCalledWith("data_folder_give_up");
  });
});

describe("the settings saves", () => {
  const HERE = "a".repeat(32);
  const row = { number: 1, name: "Blue SSD", path: "/mnt/ssd" };
  const draft: DeviceGroup<AppBackupChoice> = {
    system: "linux",
    order: [1, "default"],
    next_number: 2,
    rows: [{ ...row, renamed: true }],
  };
  const sentRows = (list: string) =>
    invoke.desktopInvokeRaw.mock.lastCall?.[1].settings[list].devices[HERE].rows;

  it("send the lists without the draft's own mark on a renamed row", async () => {
    invoke.desktopInvokeRaw.mockResolvedValue({ wrote: true });
    const app = createDefaultAppSettings();
    app.backup_folders.devices = { [HERE]: draft };
    await rpcAppSettingsSave(app);
    expect(sentRows("backup_folders")).toEqual([row]);

    const vault = {
      vault: { id: "notes" },
      unlocked_folder: { devices: {} },
      backup: { devices: { [HERE]: draft } },
    } as unknown as VaultSettings;
    await rpcVaultSettingsSave("notes", vault);
    expect(sentRows("backup")).toEqual([row]);
  });
});
