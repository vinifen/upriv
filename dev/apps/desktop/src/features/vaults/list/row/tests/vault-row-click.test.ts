/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultAppSettings,
  ROW_ARM_CONFIRM_AFTER_MS,
  type BackupsFollowWork,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import { disarmRowButton } from "@upriv/shared/react";
import { useRowArmingDismiss } from "@/hooks/useRowArmingDismiss";
import { VaultBlockCard } from "../VaultBlockCard";
import { VaultGroupRow } from "../VaultGroupRow";
import { VaultRow } from "../VaultRow";

const VAULT: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  storageMode: "encrypted",
  session: null,
  lastAccessedAt: new Date(2026, 11, 28, 22, 58).toISOString(),
};
const LAST_ACCESSED = "28/Dec/2026 22:58";

const STOPPABLE_WORK = {
  startedAt: 1_000,
  timed: true,
  stop: "ready",
  stoppingSince: null,
} as const;

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    locale: "en",
    dateFormat: { locale: "en", timeFormat: "24h", dateOrder: "day" },
  }),
}));
vi.mock("@/features/app/settings", () => ({
  useAppSettingsContext: () => ({ settings: createDefaultAppSettings() }),
}));
vi.mock("../VaultFileManagerIndicator", () => ({
  VaultFileManagerIndicator: () => null,
}));
vi.mock("@/platform/services", () => ({
  useVaultService: () => ({ canExportVault: true, canImportInto: true }),
  useVaultFileSystemService: () => ({ osPath: vi.fn(async () => ({ state: "none" })) }),
}));

const pointerDrag = {
  onStart: () => {},
  onMove: () => {},
  onEnd: () => {},
  onCancel: () => {},
};

function makeHandlers() {
  return {
    onOpenBackups: vi.fn(),
    onOpenVaultInfo: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenDelete: vi.fn(),
    onOpenResetWorkspace: vi.fn(),
    onExportVault: vi.fn(),
    onOpenDataFolder: vi.fn(),
    onOpenImportInto: vi.fn(),
    onOpenFileManager: vi.fn(),
    onLockVault: vi.fn(),
    onUnlockVault: vi.fn(),
    onCloseNow: vi.fn(),
    onStopWork: vi.fn(),
    onDeleteWork: vi.fn(),
    onStopBackupsFollow: vi.fn(),
    onPlainRecordRetry: vi.fn(),
    onPlainRecordForget: vi.fn(),
  };
}

function renderRow(
  pipelineListStatus: VaultPipelineListStatus,
  variant: "row" | "block" = "row",
  vault: VaultListItem = VAULT,
) {
  const handlers = makeHandlers();
  function Harness() {
    useRowArmingDismiss();
    if (variant === "block") {
      return createElement(VaultBlockCard, {
        vault,
        dropKey: `vault:${vault.id}`,
        pipelineListStatus,
        dragDisabled: true,
        pointerDrag,
        ...handlers,
      });
    }
    return createElement(VaultRow, {
      vault,
      dropKey: `vault:${vault.id}`,
      pipelineListStatus,
      viewMode: "default",
      dragDisabled: true,
      isDragging: false,
      isDragOver: false,
      isReorderActive: false,
      pointerDrag,
      ...handlers,
    });
  }
  const rendered = render(createElement(Harness));
  const article = rendered.container.querySelector("article") as HTMLElement;
  return { article, handlers };
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  disarmRowButton();
});

afterEach(() => {
  disarmRowButton();
  cleanup();
});

describe("a renamed vault whose folders of backups follow", () => {
  const following = (patch: Partial<BackupsFollowWork>): VaultPipelineListStatus => ({
    backupsFollowing: new Map([["notes", { ...STOPPABLE_WORK, askedAt: 1_000, ...patch }]]),
  });

  it.each(["row", "block"] as const)("shows a line with Stop, the %s still unlocks", (variant) => {
    const { article, handlers } = renderRow(following({}), variant);
    expect(screen.getByText("vault.backups_follow.moving")).toBeTruthy();
    fireEvent.click(screen.getByText("vault.backups_follow.moving"));
    expect(handlers.onUnlockVault).not.toHaveBeenCalled();
    fireEvent.click(article);
    expect(handlers.onUnlockVault).toHaveBeenCalledWith(VAULT);
    expect(screen.getByRole("button", { name: "action.stop" })).toBeTruthy();
  });

  it("says it waits its turn, and shows nothing for a moment's work", () => {
    renderRow(following({ startedAt: null, stop: "cancel" }));
    expect(screen.getByText("vault.backups_follow.queued")).toBeTruthy();
    expect(screen.getByRole("button", { name: "action.cancel" })).toBeTruthy();
    cleanup();
    renderRow(following({ askedAt: Date.now() }));
    expect(screen.queryByText("vault.backups_follow.moving")).toBeNull();
  });
});

describe("a vault that closed unexpectedly", () => {
  it.each(["row", "block"] as const)("says so in the date's place in the %s", (variant) => {
    const { article } = renderRow({}, variant, { ...VAULT, uncleanClose: true });
    expect(article.textContent).toContain("vault.closed_unexpectedly");
    expect(article.textContent).not.toContain(LAST_ACCESSED);
    expect(screen.getByTitle("unlock.unclean_close vault.last_accessed")).toBeTruthy();
  });

  it.each(["row", "block"] as const)("shows only the date otherwise in the %s", (variant) => {
    const { article } = renderRow({}, variant);
    expect(article.textContent).toContain(LAST_ACCESSED);
    expect(article.textContent).not.toContain("vault.last_accessed");
    expect(screen.getByTitle("vault.last_accessed")).toBeTruthy();
    expect(article.textContent).not.toContain("vault.closed_unexpectedly");
  });
});

describe("row context menus", () => {
  it.each(["row", "block"] as const)("opens More on the vault %s without unlocking", (variant) => {
    const { article, handlers } = renderRow({}, variant);
    expect(fireEvent.contextMenu(article)).toBe(false);
    expect(
      screen.getByRole("button", { name: "app.menu.more" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: "action.settings" }).getAttribute("aria-expanded"),
    ).toBe("false");
    expect(handlers.onUnlockVault).not.toHaveBeenCalled();
  });

  it.each(["beside", "on"])("closes the menu on a right-click %s it", (where) => {
    const { article } = renderRow({});
    const trigger = screen.getByRole("button", { name: "app.menu.more" });
    fireEvent.contextMenu(article);
    const menu = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    const target = where === "on" ? menu : menu.previousElementSibling!;
    expect(fireEvent.contextMenu(target)).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.contextMenu(article);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it.each(["default", "compact", "large", "blocks"] as const)(
    "opens the group menu without toggling it in %s view",
    (viewMode) => {
      const onToggleCollapsed = vi.fn();
      render(
        createElement(VaultGroupRow, {
          group: {
            id: "work",
            displayName: "Work",
            order: 1,
            collapsed: true,
            hidden: false,
            vaults: [],
            vaultSort: "order",
            vaultSortDirection: "asc",
          },
          groupedVaultCount: 0,
          viewMode,
          dragDisabled: true,
          isDragging: false,
          expanded: false,
          dropKey: "group:work",
          pointerDrag,
          onToggleCollapsed,
          onOpenSettings: vi.fn(),
          onOpenDelete: vi.fn(),
        }),
      );
      expect(fireEvent.contextMenu(screen.getByText("Work"))).toBe(false);
      expect(
        screen
          .getByRole("button", { name: "vault.group.open_settings" })
          .getAttribute("aria-expanded"),
      ).toBe("true");
      expect(onToggleCollapsed).not.toHaveBeenCalled();
    },
  );
});

describe("VaultRow click while work runs", () => {
  it("opens the running process modal and never stops or arms Stop from a row click", () => {
    const cases: Array<{
      pipeline: VaultPipelineListStatus;
      assertOpened: (h: ReturnType<typeof makeHandlers>) => void;
    }> = [
      {
        pipeline: {
          passwordChangeVaultIds: ["notes"],
          rowWork: new Map([["notes", STOPPABLE_WORK]]),
        },
        assertOpened: (h) => expect(h.onOpenSettings).toHaveBeenCalledWith("notes", "password"),
      },
      {
        pipeline: { kdfChangeVaultIds: ["notes"], rowWork: new Map([["notes", STOPPABLE_WORK]]) },
        assertOpened: (h) => expect(h.onOpenSettings).toHaveBeenCalledWith("notes", "kdf"),
      },
      {
        pipeline: {
          storageChangeVaultIds: ["notes"],
          rowWork: new Map([["notes", STOPPABLE_WORK]]),
        },
        assertOpened: (h) => expect(h.onOpenSettings).toHaveBeenCalledWith("notes", "storage"),
      },
      {
        pipeline: { exportingVaultIds: ["notes"], rowWork: new Map([["notes", STOPPABLE_WORK]]) },
        assertOpened: (h) => expect(h.onExportVault).toHaveBeenCalledWith(VAULT),
      },
      {
        pipeline: { dataFolderExporting: true },
        assertOpened: (h) => expect(h.onOpenDataFolder).toHaveBeenCalledOnce(),
      },
      {
        pipeline: {
          importingVaultIds: ["notes"],
          importIntoVaultIds: ["notes"],
          rowWork: new Map([["notes", STOPPABLE_WORK]]),
        },
        assertOpened: (h) => expect(h.onOpenImportInto).toHaveBeenCalledWith("notes"),
      },
      {
        pipeline: { backupJobVaultIds: ["notes"], rowWork: new Map([["notes", STOPPABLE_WORK]]) },
        assertOpened: (h) => expect(h.onOpenBackups).toHaveBeenCalledWith("notes"),
      },
      {
        pipeline: { deletingVaultIds: ["notes"], rowWork: new Map([["notes", STOPPABLE_WORK]]) },
        assertOpened: (h) => expect(h.onOpenDelete).toHaveBeenCalledWith("notes"),
      },
      {
        pipeline: {
          deletingBackupsVaultIds: ["notes"],
          rowWork: new Map([["notes", STOPPABLE_WORK]]),
        },
        assertOpened: (h) => expect(h.onOpenBackups).toHaveBeenCalledWith("notes"),
      },
    ];

    for (const variant of ["row", "block"] as const) {
      for (const item of cases) {
        const { article, handlers } = renderRow(item.pipeline, variant);
        fireEvent.click(article);
        item.assertOpened(handlers);
        expect(handlers.onStopWork).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "action.press_again_to_stop" })).toBeNull();
        cleanup();
      }
    }
  });

  it("does nothing on a row click when stoppable background work has no modal", () => {
    const { article, handlers } = renderRow({
      creatingVaultIds: ["notes"],
      rowWork: new Map([["notes", STOPPABLE_WORK]]),
    });
    expect(article.getAttribute("role")).toBeNull();
    fireEvent.click(article);
    expect(handlers.onStopWork).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "action.press_again_to_stop" })).toBeNull();
  });

  it("stops only via two clicks on the Stop button, and disarms Stop when the row is clicked", () => {
    let now = 20_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { article, handlers } = renderRow({
        passwordChangeVaultIds: ["notes"],
        rowWork: new Map([["notes", STOPPABLE_WORK]]),
      });

      const stopButton = screen.getByRole("button", { name: "action.stop" });
      fireEvent.pointerDown(stopButton);
      fireEvent.click(stopButton);
      expect(handlers.onStopWork).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "action.press_again_to_stop" })).toBeTruthy();

      // Clicking the row outside Stop disarms Stop and opens the password change modal.
      fireEvent.pointerDown(article);
      fireEvent.click(article);
      expect(handlers.onOpenSettings).toHaveBeenCalledWith("notes", "password");
      expect(handlers.onStopWork).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "action.stop" })).toBeTruthy();

      // Two presses directly on Stop confirm and stop the job.
      const stopAgain = screen.getByRole("button", { name: "action.stop" });
      fireEvent.pointerDown(stopAgain);
      fireEvent.click(stopAgain);
      now += ROW_ARM_CONFIRM_AFTER_MS + 10;
      const armedStop = screen.getByRole("button", { name: "action.press_again_to_stop" });
      fireEvent.pointerDown(armedStop);
      fireEvent.click(armedStop);
      expect(handlers.onStopWork).toHaveBeenCalledWith(VAULT);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
