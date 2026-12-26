/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RpcError } from "@upriv/shared";
import type { PlainFolderWatch, PlainHeldQuestion } from "@upriv/shared/react";
import { PlainHeldModal } from "../PlainFolderModals";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
    locale: "en",
  }),
}));

function show(question: Partial<PlainHeldQuestion> | null) {
  const watch: PlainFolderWatch = {
    question: question && {
      vaultId: "notes",
      vaultName: "Notes",
      removed: { count: 0, paths: [] },
      shrunk: { count: 0, paths: [] },
      submitting: false,
      error: null,
      ...question,
    },
    apply: vi.fn(),
    restore: vi.fn(),
    close: vi.fn(),
  };
  render(createElement(PlainHeldModal, { watch }));
  return watch;
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("PlainHeldModal", () => {
  beforeAll(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(cleanup);

  it("stays closed with nothing to ask", () => {
    show(null);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lists the files that are gone apart from the ones that lost content", () => {
    show({
      removed: { count: 60, paths: ["a.txt"] },
      shrunk: { count: 1, paths: ["b.txt"] },
    });
    const gone = screen.getByRole("list", { name: "plain.held.removed 60" });
    expect(
      within(gone)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["a.txt"]);
    expect(screen.getByText("plain.held.more 59")).toBeTruthy();
    const shorter = screen.getByRole("list", { name: "plain.held.shrunk_one" });
    expect(within(shorter).getByText("b.txt")).toBeTruthy();
  });

  it("sends each answer to its own button", () => {
    const watch = show({ removed: { count: 1, paths: ["a.txt"] } });
    press("plain.held.apply");
    expect(watch.apply).toHaveBeenCalledTimes(1);
    expect(watch.restore).not.toHaveBeenCalled();
    press("plain.held.restore");
    expect(watch.restore).toHaveBeenCalledTimes(1);
  });

  it("holds both buttons while an answer runs, and shows why one failed", () => {
    show({ removed: { count: 1, paths: ["a.txt"] }, submitting: true });
    for (const name of ["plain.held.apply", "plain.held.restore"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
    cleanup();
    show({
      removed: { count: 1, paths: ["a.txt"] },
      error: new RpcError("vault_session_broken", "x"),
    });
    expect(screen.getByRole("alert").textContent).toBe("error.vault_session_broken");
  });
});
