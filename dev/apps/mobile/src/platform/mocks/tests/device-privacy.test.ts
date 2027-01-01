import { expect, it } from "vitest";
import { createMobileMockServices } from "../createMobileMockServices";

it("keeps the empty backup group and number, rejecting outdated nickname edits", async () => {
  const { appSettings, device } = createMobileMockServices();
  const { id } = await device.info();
  const { activation } = await appSettings.load();
  if (!id || !activation || !appSettings.renameDevice) throw new Error("device missing");
  const edit = { id, activation, expected: null, feature: "backup_folders" as const, name: "Work" };
  const labels = await appSettings.renameDevice(edit);
  const saved = await appSettings.load();
  expect(saved.settings.backup_folders.devices[id].rows).toEqual([]);
  expect(saved.deviceRegistry[id]).toEqual(labels[id]);
  const clear = { ...edit, name: "", expected: labels[id] };
  const cleared = await appSettings.renameDevice(clear);
  expect(cleared[id].name).toBeUndefined();
  expect(cleared[id].number).toBe(labels[id].number);
  expect((await appSettings.load()).settings.backup_folders.devices[id].rows).toEqual([]);
  await expect(appSettings.renameDevice(clear)).rejects.toThrow("stale device");
});
