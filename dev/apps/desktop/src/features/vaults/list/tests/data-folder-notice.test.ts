/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataFolderNotice } from "@upriv/shared";
import { DataFolderNoticeProvider } from "@upriv/shared/react";
import { VaultListDataFolderNotice } from "../VaultListDataFolderNotice";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
  }),
}));

afterEach(cleanup);

const BLACK = { kind: "row", number: 1, place: 1, name: "Black", path: "/mnt/Black" } as const;
const BLUE = { kind: "row", number: 2, place: 2, name: "Blue", path: "/mnt/Blue" } as const;

function show(notice: DataFolderNotice | null, opening = false) {
  const view = { notice, opening, open: vi.fn(), dismiss: vi.fn() };
  render(
    createElement(DataFolderNoticeProvider, {
      value: view,
      children: createElement(VaultListDataFolderNotice),
    }),
  );
  return view;
}

describe("VaultListDataFolderNotice", () => {
  it("says which data folder opened, and offers the one used last time", () => {
    const view = show({
      kind: "opened",
      change: { list: "data_folder", to: BLACK, skipped: null, last: BLUE },
    });
    const text = screen.getByRole("status").textContent;
    expect(text).toContain("folder_list.switch.data_folder_opened");
    expect(text).toContain("folder_list.switch.data_folder_last Blue");
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder.open_choice Blue" }));
    expect(view.open).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "action.close" }));
    expect(view.dismiss).toHaveBeenCalledTimes(1);
  });

  it("offers nothing to open while the last one is the one that is away", () => {
    show({
      kind: "opened",
      change: {
        list: "data_folder",
        to: BLACK,
        skipped: { choice: BLUE, reason: "missing" },
        last: BLUE,
      },
    });
    expect(screen.queryByRole("button", { name: /open_choice/ })).toBeNull();
  });

  it("waits while the offered one opens", () => {
    show({ kind: "returned", choice: BLUE }, true);
    expect(
      screen.getByRole("button", { name: "modal.data_folder.open_choice Blue" }),
    ).toHaveProperty("disabled", true);
  });

  it("shows nothing with nothing to say", () => {
    show(null);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
