/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { VaultListItem } from "@upriv/shared";
import { CloseNowModal, type CloseNowTarget } from "../CloseNowModal";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));

function vault(
  id: string,
  storageMode: VaultListItem["storageMode"],
  unsaved = false,
): CloseNowTarget {
  return { kind: "vault", vault: { id, displayName: id, storageMode } as VaultListItem, unsaved };
}

const QUIT: CloseNowTarget = { kind: "quit", vaultsOpen: true, workRunning: true };

function modal(props: Partial<Parameters<typeof CloseNowModal>[0]>) {
  return createElement(CloseNowModal, {
    target: vault("notes", "encrypted"),
    asks: true,
    onCancel: () => {},
    onConfirm: () => {},
    ...props,
  });
}

function confirm() {
  fireEvent.click(screen.getByRole("button", { name: "modal.lock_now.confirm" }));
}

describe("CloseNowModal", () => {
  beforeAll(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(cleanup);

  it("stays closed with no target", () => {
    render(modal({ target: null }));
    expect(screen.queryByText("modal.lock_now.title")).toBeNull();
  });

  it("says the folder is not wiped only on a plain-text vault", () => {
    const { rerender } = render(modal({}));
    expect(screen.getByText("modal.lock_now.no_backup")).toBeTruthy();
    expect(screen.getByText("modal.lock_now.changes_lost")).toBeTruthy();
    expect(screen.queryByText("modal.lock_now.not_wiped")).toBeNull();
    rerender(modal({ target: vault("notes", "plain_text") }));
    expect(screen.getByText("modal.lock_now.no_backup")).toBeTruthy();
    expect(screen.getByText("modal.lock_now.changes_lost_plain")).toBeTruthy();
    expect(screen.getByText("modal.lock_now.not_wiped")).toBeTruthy();
  });

  it("names unsaved editor tabs only when there are some", () => {
    const { rerender } = render(modal({}));
    expect(screen.queryByText("modal.lock_now.unsaved")).toBeNull();
    rerender(modal({ target: vault("notes", "encrypted", true) }));
    expect(screen.getByText("modal.lock_now.unsaved")).toBeTruthy();
  });

  it("asks only about quitting while a stopped export is being wiped", () => {
    render(modal({ target: { kind: "quit", vaultsOpen: false, workRunning: false } }));
    expect(screen.getByText("modal.quit_now.title")).toBeTruthy();
    expect(screen.getByText("modal.quit_now.wipe_later")).toBeTruthy();
    expect(screen.getByRole("button", { name: "quit.quit_now" })).toBeTruthy();
    expect(screen.getByRole("checkbox")).toBeTruthy();
    expect(screen.queryByText("modal.quit_now.no_backup")).toBeNull();
  });

  it("lists what the quit gives up for every vault and the running work", () => {
    render(modal({ target: QUIT }));
    expect(screen.getByText("modal.quit_now.title")).toBeTruthy();
    expect(screen.getByText("modal.quit_now.intro")).toBeTruthy();
    for (const key of [
      "modal.quit_now.stops_work",
      "modal.quit_now.no_backup",
      "modal.quit_now.changes_lost",
      "modal.quit_now.not_wiped",
      "modal.quit_now.previews",
    ]) {
      expect(screen.getByText(key)).toBeTruthy();
    }
    expect(screen.queryByText("modal.lock_now.unsaved")).toBeNull();
  });

  it("offers Don't ask again only while the setting is on, for a vault and the quit alike", () => {
    const { rerender } = render(modal({ asks: false }));
    expect(screen.queryByRole("checkbox")).toBeNull();
    rerender(modal({ asks: true }));
    expect(screen.getByRole("checkbox")).toBeTruthy();
    rerender(modal({ target: QUIT, asks: true }));
    expect(screen.getByRole("checkbox")).toBeTruthy();
  });

  it("confirms with the checkbox as it stands", () => {
    const onConfirm = vi.fn();
    render(modal({ onConfirm }));
    confirm();
    expect(onConfirm).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByText("modal.lock_now.dont_ask_hint")).toBeTruthy();
    confirm();
    expect(onConfirm).toHaveBeenLastCalledWith(true);
  });

  it("clears the checkbox for the next target", () => {
    const onConfirm = vi.fn();
    const { rerender } = render(modal({ onConfirm }));
    fireEvent.click(screen.getByRole("checkbox"));
    rerender(modal({ onConfirm, target: vault("photos", "encrypted") }));
    confirm();
    expect(onConfirm).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("checkbox"));
    rerender(modal({ onConfirm, target: QUIT }));
    fireEvent.click(screen.getByRole("button", { name: "quit.quit_now" }));
    expect(onConfirm).toHaveBeenLastCalledWith(false);
  });
});
