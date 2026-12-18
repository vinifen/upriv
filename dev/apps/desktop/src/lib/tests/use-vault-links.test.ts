/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useVaultLinks } from "@upriv/shared/react";
import type { VaultService } from "@upriv/shared";

function setup(ask = true) {
  const settings = { file_manager: { confirm_delete: true, confirm_suspicious_links: ask } };
  const service = { getSettings: vi.fn(async () => settings), registerSettings: vi.fn() };
  const open = vi.fn();
  const { result } = renderHook(() =>
    useVaultLinks("notes", true, service as unknown as VaultService, vi.fn()),
  );
  return { result, service, open };
}

it("opens ordinary links immediately and always blocks invalid destinations", () => {
  const { result, service, open } = setup(false);
  for (const href of [
    "https://example.org/",
    "mailto:a@example.org",
    "file:///etc",
    "javascript:void(0)",
  ]) {
    result.current.request(href, "Docs", open);
  }
  expect(open.mock.calls).toEqual([["https://example.org/"], ["mailto:a@example.org"]]);
  expect(service.getSettings).not.toHaveBeenCalled();
});

it.each([
  ["http://example.org/", "Docs"],
  ["https://bit.ly/a", "Docs"],
  ["https://127.0.0.1/", "Docs"],
  ["https://[::1]/", "Docs"],
  ["https://xn--bcher-kva.example/", "Docs"],
  ["https://example.org/", "example.net"],
])("asks for %s and never saves on cancel", async (href, label) => {
  const { result, service, open } = setup();
  await act(async () => result.current.request(href, label, open));
  expect(result.current.url).toBe(href);
  act(() => result.current.setSkip(true));
  act(() => result.current.cancel());
  expect(open).not.toHaveBeenCalled();
  expect(service.registerSettings).not.toHaveBeenCalled();
  expect(result.current.skip).toBe(false);
});

it("persists only this vault's link choice on confirmation", async () => {
  const { result, service, open } = setup();
  await act(async () => result.current.request("http://example.org/", "", open));
  act(() => result.current.setSkip(true));
  await act(async () => result.current.confirm());
  expect(open).toHaveBeenCalledWith("http://example.org/");
  expect(service.registerSettings).toHaveBeenCalledWith("notes", {
    file_manager: { confirm_delete: true, confirm_suspicious_links: false },
  });
});

it("honors the saved preference", async () => {
  const { result, open } = setup(false);
  await act(async () => result.current.request("http://example.org/", "", open));
  expect(open).toHaveBeenCalledOnce();
  expect(result.current.url).toBeUndefined();
});

it("reports all warnings for one link and clears them on cancel", async () => {
  const { result, open } = setup();
  await act(async () => result.current.request("http://bit.ly/test", "https://example.org", open));
  expect(result.current.warnings).toEqual([
    { reason: "mismatch", params: { displayed: "example.org", host: "bit.ly" } },
    { reason: "http" },
    { reason: "shortener" },
  ]);
  act(() => result.current.cancel());
  expect(result.current.warnings).toEqual([]);
});
