/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ErrorMessage, VaultListItem, VaultRowWork } from "@upriv/shared";
import { VaultLifecycleModal } from "../VaultLifecycleModal";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}${JSON.stringify(params)}` : key,
    locale: "en",
  }),
}));
vi.mock("@/platform/services", () => ({
  useVaultLifecycleService: () => ({ validateLifecyclePassword: (value: string) => value !== "" }),
  useOptionalClipboardService: () => null,
}));
vi.mock("@/lib/rpc", () => ({ rpcVaultUnlockedDestination: vi.fn() }));

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

const NOTES = {
  id: "notes",
  displayName: "Notes",
  session: "opening",
  storageMode: "encrypted",
} as unknown as VaultListItem;

function show(work: VaultRowWork | null, pipelineStep = 0) {
  render(
    createElement(VaultLifecycleModal, {
      vault: NOTES,
      open: true,
      submitting: true,
      pipelineStep,
      work,
      initialPassword: "pass-word-ok",
      destination: { outcome: "off" },
      onClose: () => {},
      onConfirm: () => {},
      onStop: () => {},
      onRebuild: () => {},
    }),
  );
}

const running = (startedAt: number | null): VaultRowWork => ({
  startedAt,
  timed: false,
  stop: "ready",
  stoppingSince: null,
});

describe("VaultLifecycleModal while an open runs", () => {
  it("shows the step on one line, with no bar, and keeps Stop", () => {
    show(running(Date.now()), 1);
    expect(screen.getByRole("status").textContent).toContain("unlock.step.open_session");
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("button", { name: "action.stop" })).toBeTruthy();
  });

  it("says Queued until core starts the open", () => {
    show(running(null));
    expect(screen.getByRole("status").textContent).toContain("vault.status.queued");
  });

  it("drops the line once Stop waits for the open to end", () => {
    show({ ...running(Date.now()), stop: "stopping", stoppingSince: Date.now() });
    expect(screen.queryByText("unlock.step.unlock_keys")).toBeNull();
  });
});

describe("VaultLifecycleModal before the password", () => {
  function ask(vault: VaultListItem, verifyError: ErrorMessage | null = null) {
    render(
      createElement(VaultLifecycleModal, {
        vault,
        open: true,
        verifyError,
        destination: { outcome: "off" },
        onClose: () => {},
        onConfirm: () => {},
        onStop: () => {},
        onRebuild: () => {},
      }),
    );
  }
  const closed = { ...NOTES, session: null } as unknown as VaultListItem;

  it("names the unlock effort the header states, and nothing when it did not read", () => {
    ask({ ...closed, kdf: { memoryMib: 1536, passes: 4 } } as VaultListItem);
    const line = screen.getByText(/^unlock\.effort/).textContent ?? "";
    expect(line).toContain("vault.kdf.cost");
    expect(line).toContain("vault.kdf.memory_gib");
    expect(line).toContain("1.5");
    cleanup();
    ask(closed);
    expect(screen.queryByText(/^unlock\.effort/)).toBeNull();
  });

  it("says that the vault was not locked the last time, until an error shows", () => {
    ask({ ...closed, uncleanClose: true });
    expect(screen.getByText("unlock.unclean_close")).toBeTruthy();
    cleanup();
    ask({ ...closed, uncleanClose: true }, { key: "error.wrong_password" });
    expect(screen.queryByText("unlock.unclean_close")).toBeNull();
    cleanup();
    ask(closed);
    expect(screen.queryByText("unlock.unclean_close")).toBeNull();
  });

  it("shows a refusal for lack of RAM with its sizes", () => {
    ask(closed, {
      key: "error.insufficient_ram_free",
      params: { needed: "320.0 MB", available: "200.0 MB" },
    });
    expect(
      screen.getByText('error.insufficient_ram_free{"needed":"320.0 MB","available":"200.0 MB"}'),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "unlock.rebuild" })).toBeNull();
  });
});

it("keeps the retry field local to the current unlock dialog", () => {
  const dialog = (vault: VaultListItem, open: boolean, initialPassword?: string) =>
    createElement(VaultLifecycleModal, {
      vault,
      open,
      initialPassword,
      destination: { outcome: "off" },
      onClose: vi.fn(),
      onConfirm: vi.fn(),
      onStop: vi.fn(),
      onRebuild: vi.fn(),
    });
  const view = render(dialog(NOTES, true, "retry"));
  view.rerender(dialog(NOTES, true));
  expect(screen.getByDisplayValue("retry")).toBeTruthy();
  view.rerender(dialog({ ...NOTES, id: "other" }, true));
  expect(screen.queryByDisplayValue("retry")).toBeNull();
  view.rerender(dialog(NOTES, true, "reopened"));
  expect(screen.getByDisplayValue("reopened")).toBeTruthy();
  view.rerender(dialog(NOTES, false));
  view.rerender(dialog(NOTES, true));
  expect(screen.queryByDisplayValue("reopened")).toBeNull();
});
