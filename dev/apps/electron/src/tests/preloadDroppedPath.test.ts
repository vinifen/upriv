import { expect, it, vi } from "vitest";
import type { UprivDesktopApi } from "../preload";

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  getPathForFile: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: electron,
  ipcRenderer: {},
  webUtils: { getPathForFile: electron.getPathForFile },
}));

it("gives a dropped file's path as the system names it, spaces at its end included", async () => {
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  await import("../preload");
  vi.unstubAllGlobals();
  const api: UprivDesktopApi = electron.exposeInMainWorld.mock.calls[0]![1];
  electron.getPathForFile.mockReturnValueOnce("/home/a/notes ");
  expect(api.getPathForFile({})).toBe("/home/a/notes ");
  // Something dropped from a page has no path.
  electron.getPathForFile.mockReturnValueOnce("");
  expect(api.getPathForFile({})).toBeUndefined();
  electron.getPathForFile.mockImplementationOnce(() => {
    throw new TypeError("not a File");
  });
  expect(api.getPathForFile({})).toBeUndefined();
});
