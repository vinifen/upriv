import { afterEach, expect, it, vi } from "vitest";
import type { UprivDesktopApi } from "../preload";
const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn().mockResolvedValue({ ok: true, value: null }),
  getPathForFile: vi.fn().mockReturnValue("/tmp/dropped"),
}));
vi.mock("electron", () => ({ contextBridge: bridge, ipcRenderer: bridge, webUtils: bridge }));
afterEach(() => vi.unstubAllGlobals());

it("accepts only chosen roots or trusted file drops and forgets them on close", async () => {
  const events = new Map<string, (event: unknown) => void>();
  class DropZone {
    hasAttribute(name: string) {
      return name === "data-overwrite-drop";
    }
  }
  vi.stubGlobal("window", { addEventListener: events.set.bind(events) });
  vi.stubGlobal("HTMLElement", DropZone);
  await import("../preload");
  const api: UprivDesktopApi = bridge.exposeInMainWorld.mock.calls[0]![1];
  const request = (...paths: string[]) => api.invoke("external_overwrite", { paths });
  const drop = (isTrusted: boolean) =>
    events.get("drop")!({
      isTrusted,
      composedPath: () => [new DropZone()],
      dataTransfer: { files: [{}], getData: () => "" },
    });
  drop(false);
  expect((await request("/tmp/dropped")).ok).toBe(false);
  expect(bridge.invoke).not.toHaveBeenCalled();
  drop(true);
  bridge.invoke.mockResolvedValueOnce({ ok: true, value: ["/tmp/first", "/tmp/second"] });
  await api.invoke("pick_file", { multiple: true, originals: true });
  expect((await request("/tmp/first", "/tmp/second", "/tmp/dropped")).ok).toBe(true);
  expect((await request("/tmp/first", "/tmp")).ok).toBe(false);
  api.retainOriginals(["/tmp/first", "/tmp/unselected"]);
  expect((await request("/tmp/first")).ok).toBe(true);
  expect((await request("/tmp/second")).ok).toBe(false);
  expect((await request("/tmp/dropped")).ok).toBe(false);
  expect((await request("/tmp/unselected")).ok).toBe(false);
  bridge.invoke.mockResolvedValueOnce({ ok: true, value: "\\\\server\\share\\file" });
  await api.invoke("pick_file", { originals: true });
  expect((await request("//server/share/file")).ok).toBe(true);
  bridge.invoke.mockResolvedValueOnce({ ok: true, value: "/tmp/late" });
  const pending = api.invoke("pick_directory", { originals: true });
  api.retainOriginals([]);
  await pending;
  expect((await request("/tmp/late")).ok).toBe(false);
  expect((await request("/tmp/first")).ok).toBe(false);
  expect((await request("/tmp/dropped")).ok).toBe(false);
});
