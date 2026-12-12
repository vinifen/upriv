/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDefaultAppSettings, LOADING_APPEAR_DELAY_MS } from "@upriv/shared";
import { publishQuitClose } from "@/lib/quitClose";
import { publishRunningWork } from "@/lib/runningWork";

const events = vi.hoisted(() => ({ quit: null as null | ((payload: unknown) => void) }));

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/features/system/settings", () => ({
  useAppSettingsContext: () => ({ settings: createDefaultAppSettings(), patchSettings: vi.fn() }),
}));
vi.mock("@/features/vaults/lifecycle", () => ({ CloseNowModal: () => null }));
vi.mock("@/lib/useDesktopEvent", () => ({
  useDesktopEvent: (name: string, handler: (payload: unknown) => void) => {
    if (name === "quit_closing") events.quit = handler;
  },
}));

import { QuitClosingOverlay } from "../QuitClosingOverlay";

function startQuit() {
  act(() => events.quit?.({ now: false }));
}

describe("QuitClosingOverlay", () => {
  beforeAll(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    act(() => {
      publishQuitClose([]);
      publishRunningWork({ items: [], closing: 0 });
    });
  });

  it("offers Quit now only once a quit without vaults or work lingers", () => {
    vi.useFakeTimers();
    render(createElement(QuitClosingOverlay));
    startQuit();
    expect(screen.getByText("quit.quitting.title")).toBeTruthy();
    expect(screen.getByText("quit.quitting.body")).toBeTruthy();
    expect(screen.queryByText("quit.locking.title")).toBeNull();
    expect(screen.queryByRole("button", { name: "quit.lock_now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "quit.quit_now" })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(LOADING_APPEAR_DELAY_MS + 1000);
    });
    expect(screen.getByRole("button", { name: "quit.quit_now" })).toBeTruthy();
  });

  it("speaks of locking during work only when a vault is open", () => {
    const job = {
      key: "export",
      label: "Export",
      startedAt: null,
      stoppingSince: null,
      stoppable: true,
      stop: vi.fn(),
    };
    render(createElement(QuitClosingOverlay));
    act(() => publishRunningWork({ items: [job], closing: 0 }));
    startQuit();
    expect(screen.getByText("quit.work.body_no_vault")).toBeTruthy();
    expect(screen.getByRole("button", { name: "quit.quit_now" })).toBeTruthy();
    act(() =>
      publishQuitClose([{ vaultId: "notes", name: "Notes", stage: "waiting", startedAt: null }]),
    );
    expect(screen.getByText("quit.work.body")).toBeTruthy();
    expect(screen.getByRole("button", { name: "quit.lock_now" })).toBeTruthy();
  });

  it("lists each vault the quit closes, with Close now", () => {
    render(createElement(QuitClosingOverlay));
    act(() =>
      publishQuitClose([
        { vaultId: "notes", name: "Notes", stage: "flush", startedAt: Date.now() },
      ]),
    );
    startQuit();
    expect(screen.getByText("quit.locking.title")).toBeTruthy();
    expect(screen.getByText("Notes")).toBeTruthy();
    expect(screen.getByText("vault.status.locking")).toBeTruthy();
    expect(screen.getByRole("button", { name: "quit.lock_now" })).toBeTruthy();
  });

  it("names a vault's erase step, with how long its close has run", () => {
    render(createElement(QuitClosingOverlay));
    act(() =>
      publishQuitClose([
        { vaultId: "notes", name: "Notes", stage: "erase", startedAt: Date.now() - 5_000 },
        { vaultId: "photos", name: "Photos", stage: "waiting", startedAt: null },
      ]),
    );
    startQuit();
    const notes = screen.getByText("Notes").closest("li") as HTMLElement;
    expect(notes.textContent).toContain("vault.status.erasing");
    expect(notes.querySelector("[aria-label^='loading.elapsed']")).not.toBeNull();
    const photos = screen.getByText("Photos").closest("li") as HTMLElement;
    expect(photos.textContent).toContain("vault.status.queued");
    expect(photos.querySelector("[aria-label^='loading.elapsed']")).toBeNull();
  });
});
