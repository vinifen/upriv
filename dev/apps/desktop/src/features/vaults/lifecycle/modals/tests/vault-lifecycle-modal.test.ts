/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { VaultListItem, VaultRowWork } from "@upriv/shared";
import { VaultLifecycleModal } from "../VaultLifecycleModal";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/platform/services", () => ({
  useVaultLifecycleService: () => ({ validateLifecyclePassword: (value: string) => value !== "" }),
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
  storageMode: "encrypted_dir",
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
