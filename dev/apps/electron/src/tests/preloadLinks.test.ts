import { afterEach, expect, it, vi } from "vitest";
import type { UprivDesktopApi } from "../preload";

const bridge = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), send: vi.fn() }));
vi.mock("electron", () => ({ contextBridge: bridge, ipcRenderer: bridge, webUtils: {} }));
afterEach(() => vi.unstubAllGlobals());

it("only opens the activated anchor once, including keyboard and middle clicks", async () => {
  const events = new Map<string, (event: Partial<MouseEvent>) => void>();
  class Anchor {
    target = "_blank";
    href = "https://example.org/";
    textContent = "Docs";
    closest() {
      return { dataset: { vaultLinks: "notes" } };
    }
  }
  vi.stubGlobal("HTMLAnchorElement", Anchor);
  vi.stubGlobal("window", { addEventListener: events.set.bind(events) });
  await import("../preload");
  const api: UprivDesktopApi = bridge.exposeInMainWorld.mock.calls[0]![1];
  const request = vi.fn();
  const off = api.onVaultLink(request);
  const link = new Anchor();
  const click = (isTrusted: boolean, button: number) => {
    const type = button === 0 ? "click" : "auxclick";
    events.get(type)!({
      type,
      button,
      isTrusted,
      preventDefault: vi.fn(),
      composedPath: () => [link as unknown as EventTarget],
    });
  };
  click(false, 0);
  click(true, 2);
  expect(request).not.toHaveBeenCalled();
  click(true, 0);
  expect(request).toHaveBeenCalledWith("notes", link.href, "Docs", expect.any(Function));
  expect(bridge.send).not.toHaveBeenCalled();
  const open = request.mock.calls[0]![3];
  link.href = "https://changed.example/";
  open();
  open();
  expect(bridge.send).toHaveBeenCalledTimes(1);
  expect(bridge.send).toHaveBeenCalledWith("upriv-open-link", "https://example.org/");
  click(true, 1);
  expect(request).toHaveBeenCalledTimes(2);
  off();
  click(true, 0);
  expect(request).toHaveBeenCalledTimes(2);
});
