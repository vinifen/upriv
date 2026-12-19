/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDefaultAppSettings, LOADING_APPEAR_DELAY_MS } from "@upriv/shared";
import { publishQuitClose } from "@/lib/quitClose";
import { publishRunningWork } from "@/lib/runningWork";

const events = vi.hoisted(() => ({
  hurry: vi.fn(async (_id: string, _only: boolean) => true),
  request: null as null | ((payload: unknown) => void),
  modal: null as null | {
    target: unknown;
    onCancel: () => void;
    onConfirm: (skip: boolean) => Promise<void>;
  },
  quit: null as null | ((payload: unknown) => void),
  cancelled: null as null | ((payload: unknown) => void),
  asks: true,
  patchSettings: vi.fn(async (_patch: unknown) => true),
}));

vi.mock("@/lib/rpc", async (original) => ({
  ...(await original<typeof import("@/lib/rpc")>()),
  rpcVaultCloseHurry: events.hurry,
}));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/features/system/settings", () => ({
  useAppSettingsContext: () => {
    const settings = createDefaultAppSettings();
    return {
      settings: { ...settings, ui: { ...settings.ui, lifecycle_confirm_quit_now: events.asks } },
      patchSettings: events.patchSettings,
    };
  },
}));
vi.mock("@/features/vaults/lifecycle", () => ({
  CloseNowModal: (props: typeof events.modal) => {
    events.modal = props;
    return null;
  },
}));
vi.mock("@/lib/useDesktopEvent", () => ({
  useDesktopEvent: (name: string, handler: (payload: unknown) => void) => {
    if (name === "quit_now_requested") events.request = handler;
    if (name === "quit_closing") events.quit = handler;
    if (name === "quit_now_cancelled") events.cancelled = handler;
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
    events.asks = true;
    events.patchSettings.mockReset();
    events.patchSettings.mockImplementation(async () => true);
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    act(() => {
      publishQuitClose([]);
      publishRunningWork({ items: [], closing: 0 });
    });
  });

  it("keeps Stop independent as queued vaults start their backups", async () => {
    vi.useFakeTimers();
    render(createElement(QuitClosingOverlay));
    const publish = (next: boolean) =>
      act(() =>
        publishQuitClose([
          { vaultId: "a", name: "A", stage: next ? "closed" : "backup", startedAt: 1 },
          { vaultId: "b", name: "B", stage: next ? "backup" : "waiting", startedAt: null },
          { vaultId: "c", name: "C", stage: "waiting", startedAt: null },
        ]),
      );
    publish(false);
    startQuit();
    await act(() => vi.advanceTimersByTime(1000));
    for (const id of ["a", "b", "c"]) {
      if (id === "b") publish(true);
      const button = screen.getByText(id === "c" ? "quit.skip_backup" : "action.stop");
      fireEvent.click(button);
      await act(() => vi.advanceTimersByTime(500));
      await act(async () => {
        fireEvent.click(button);
      });
      expect(events.hurry).toHaveBeenLastCalledWith(id, true);
    }
    expect(screen.getByText("quit.backup_skipped")).toBeDefined();
  });

  it("takes the quit dialog's request, then answers it with Cancel or Quit now", async () => {
    const quitNow = vi.fn();
    const quitNowTaken = vi.fn();
    vi.stubGlobal("upriv", { quitNow, quitNowTaken });
    render(createElement(QuitClosingOverlay));
    act(() => events.request?.({ id: 7, vaultsOpen: true }));
    expect(quitNowTaken).toHaveBeenCalledWith(7);
    expect(events.modal?.target).toEqual({ kind: "quit", vaultsOpen: true, workRunning: false });
    expect(quitNow).not.toHaveBeenCalled();
    act(() => events.modal?.onCancel());
    expect(quitNow).toHaveBeenCalledWith(7, false);
    act(() => events.request?.({ id: 8, vaultsOpen: false }));
    await act(async () => {
      await events.modal?.onConfirm(false);
    });
    expect(quitNow).toHaveBeenLastCalledWith(8);
    expect(events.patchSettings).not.toHaveBeenCalled();
    expect(events.modal?.target).toBeNull();
  });

  it("speaks of vaults that may be open when main could not tell", () => {
    vi.stubGlobal("upriv", { quitNow: vi.fn(), quitNowTaken: vi.fn() });
    render(createElement(QuitClosingOverlay));
    act(() => events.request?.({ id: 3, vaultsOpen: null }));
    expect(events.modal?.target).toEqual({ kind: "quit", vaultsOpen: null, workRunning: false });
  });

  it("ignores a request it cannot read", () => {
    const quitNowTaken = vi.fn();
    vi.stubGlobal("upriv", { quitNow: vi.fn(), quitNowTaken });
    render(createElement(QuitClosingOverlay));
    act(() => events.request?.({ vaultsOpen: true }));
    act(() => events.request?.(null));
    expect(quitNowTaken).not.toHaveBeenCalled();
    expect(events.modal?.target).toBeNull();
  });

  it("closes its window when main withdraws the request", () => {
    vi.stubGlobal("upriv", { quitNow: vi.fn(), quitNowTaken: vi.fn() });
    render(createElement(QuitClosingOverlay));
    act(() => events.request?.({ id: 4, vaultsOpen: true }));
    expect(events.modal?.target).not.toBeNull();
    act(() => events.cancelled?.(null));
    expect(events.modal?.target).toBeNull();
  });

  it("quits at once, with no window, while Ask before Quit now is off", () => {
    events.asks = false;
    const quitNow = vi.fn();
    const quitNowTaken = vi.fn();
    vi.stubGlobal("upriv", { quitNow, quitNowTaken });
    render(createElement(QuitClosingOverlay));
    act(() => events.request?.({ id: 5, vaultsOpen: true }));
    expect(quitNowTaken).toHaveBeenCalledWith(5);
    expect(quitNow).toHaveBeenCalledWith(5);
    expect(events.modal?.target).toBeNull();
  });

  it("turns off its own setting with Don't ask again, before quitting", async () => {
    const quitNow = vi.fn();
    vi.stubGlobal("upriv", { quitNow, quitNowTaken: vi.fn() });
    render(createElement(QuitClosingOverlay));
    act(() => events.request?.({ id: 6, vaultsOpen: true }));
    await act(async () => {
      await events.modal?.onConfirm(true);
    });
    expect(events.patchSettings).toHaveBeenCalledWith({
      ui: { lifecycle_confirm_quit_now: false },
    });
    expect(events.patchSettings.mock.calls[0]?.[0]).not.toHaveProperty(
      "ui.lifecycle_confirm_close_now",
    );
    expect(quitNow).toHaveBeenCalledWith(6);
  });

  it("still quits when Don't ask again does not save", async () => {
    const quitNow = vi.fn();
    vi.stubGlobal("upriv", { quitNow, quitNowTaken: vi.fn() });
    events.patchSettings.mockImplementation(async () => {
      throw new Error("io_error");
    });
    render(createElement(QuitClosingOverlay));
    act(() => events.request?.({ id: 9, vaultsOpen: false }));
    await act(async () => {
      await events.modal?.onConfirm(true);
    });
    expect(quitNow).toHaveBeenCalledWith(9);
  });

  it("asks before the quit window's Quit now during a normal quit, then hurries it", async () => {
    const quitNow = vi.fn();
    vi.stubGlobal("upriv", { quitNow, quitNowTaken: vi.fn() });
    render(createElement(QuitClosingOverlay));
    act(() =>
      publishQuitClose([{ vaultId: "notes", name: "Notes", stage: "flush", startedAt: 1 }]),
    );
    startQuit();
    act(() => screen.getByRole("button", { name: "quit.quit_now" }).click());
    expect(events.modal?.target).toEqual({ kind: "quit", vaultsOpen: true, workRunning: false });
    await act(async () => {
      await events.modal?.onConfirm(false);
    });
    expect(quitNow).toHaveBeenCalledWith(undefined);
  });

  it("offers Quit now only once a quit without vaults or work lingers", () => {
    vi.useFakeTimers();
    render(createElement(QuitClosingOverlay));
    startQuit();
    expect(screen.getByText("quit.quitting.title")).toBeTruthy();
    expect(screen.getByText("quit.quitting.body")).toBeTruthy();
    expect(screen.queryByText("quit.locking.title")).toBeNull();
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
    expect(screen.getByRole("button", { name: "quit.quit_now" })).toBeTruthy();
  });

  it("lists each vault the quit closes, with Quit now", () => {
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
    expect(screen.getByRole("button", { name: "quit.quit_now" })).toBeTruthy();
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
