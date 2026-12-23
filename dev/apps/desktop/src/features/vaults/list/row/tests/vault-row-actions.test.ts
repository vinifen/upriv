/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultAppSettings,
  type OsFolderAnswer,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import { pressMoreOptions } from "@/lib/tests/pressMoreOptions";
import { VaultRowActions } from "../VaultRowActions";

/** The vault has no unlocked folder unless a test says otherwise. */
const NO_FOLDER: OsFolderAnswer = { state: "none" };
const READY: OsFolderAnswer = { state: "ready", osPath: "/mnt/upriv-unlocked/Notes" };
const fileSystem = vi.hoisted(() => ({
  osPath: vi.fn<() => Promise<OsFolderAnswer>>(),
}));
const rpc = vi.hoisted(() => ({ rpcRevealOsPath: vi.fn(async () => undefined) }));
const vaultService = vi.hoisted(() => ({ canExportVault: false, canImportInto: true }));

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/features/system/settings", () => ({
  useAppSettingsContext: () => ({ settings: createDefaultAppSettings() }),
}));
vi.mock("@/platform/services", () => ({
  useVaultService: () => vaultService,
  useVaultFileSystemService: () => fileSystem,
}));
vi.mock("@/lib/rpc", () => rpc);
vi.mock("@/lib/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/invoke")>()),
  isElectronRenderer: () => true,
}));

const OPEN = {
  id: "notes",
  displayName: "Notes",
  storageMode: "encrypted",
  session: "open",
} as VaultListItem;
const CLOSED = { ...OPEN, session: null } as VaultListItem;

/** The row's actions; `strict` mounts them the way the app's development build does. */
function show(
  vault: VaultListItem,
  pipelineListStatus: VaultPipelineListStatus = {},
  strict = false,
) {
  const handlers = {
    onCloseNow: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenDelete: vi.fn(),
    onOpenResetWorkspace: vi.fn(),
    onDeleteWork: vi.fn(),
    onOpenImportInto: vi.fn(),
  };
  const actions = createElement(VaultRowActions, {
    vault,
    pipelineListStatus,
    onOpenBackups: () => {},
    onOpenVaultInfo: () => {},
    onExportVault: () => {},
    onOpenFileManager: () => {},
    ...handlers,
  });
  render(strict ? createElement(StrictMode, null, actions) : actions);
  return handlers;
}

function moreButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "app.menu.more" }) as HTMLButtonElement;
}

function settingsButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "action.settings" }) as HTMLButtonElement;
}

/** By text: the popover stays hidden until a real layout positions it, and hides names too. */
function menuItem(label: string): HTMLButtonElement | null {
  return screen.queryByText(label)?.closest("button") ?? null;
}

/** A menu item that shows once an answer lands. */
function itemShown(label: string): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const item = menuItem(label);
    expect(item).not.toBeNull();
    return item!;
  });
}

function closeNowItem(): HTMLButtonElement | null {
  return menuItem("action.lock_now");
}

beforeAll(() => {
  window.requestAnimationFrame = (run) => {
    run(0);
    return 0;
  };
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  fileSystem.osPath.mockReset();
  fileSystem.osPath.mockResolvedValue(NO_FOLDER);
});
afterEach(cleanup);

describe("Open unlocked folder in More options", () => {
  it("reveals the vault's folder, also in a Strict Mode build", async () => {
    fileSystem.osPath.mockResolvedValue(READY);
    show(OPEN, {}, true);
    fireEvent.click(moreButton());
    fireEvent.click(await itemShown("action.open_unlocked_folder"));
    await waitFor(() =>
      expect(rpc.rpcRevealOsPath).toHaveBeenCalledWith("/mnt/upriv-unlocked/Notes"),
    );
  });

  it("is not offered while the vault has no folder, and nothing is said", async () => {
    show(OPEN);
    fireEvent.click(moreButton());
    await waitFor(() => expect(fileSystem.osPath).toHaveBeenCalled());
    expect(menuItem("action.open_unlocked_folder")).toBeNull();
    expect(screen.queryByText(/unlocked_folder/)).toBeNull();
  });

  it("shows up once the folder is there, asked again when the menu opens", async () => {
    show(OPEN);
    await waitFor(() => expect(fileSystem.osPath).toHaveBeenCalled());
    fileSystem.osPath.mockResolvedValue(READY);
    fireEvent.click(moreButton());
    await itemShown("action.open_unlocked_folder");
  });

  it("is not offered on a closed vault, and asks nothing", () => {
    show(CLOSED);
    fireEvent.click(moreButton());
    expect(menuItem("action.open_unlocked_folder")).toBeNull();
    expect(fileSystem.osPath).not.toHaveBeenCalled();
  });
});

describe("Close now in More options", () => {
  it("is there while the vault is open", () => {
    show(OPEN);
    fireEvent.click(moreButton());
    expect(closeNowItem()).not.toBeNull();
  });

  it("is there during a running close, and runs from there", () => {
    const { onCloseNow } = show(OPEN, { closingVaultIds: ["notes"] });
    fireEvent.click(moreButton());
    fireEvent.click(closeNowItem()!);
    expect(onCloseNow).toHaveBeenCalledWith(OPEN);
  });

  it("opens the menu for a close waiting in the queue", () => {
    show(OPEN, { queuedVaultIds: ["notes"], queuedOpenVaultIds: [] });
    expect(moreButton().disabled).toBe(false);
    fireEvent.click(moreButton());
    expect(closeNowItem()?.disabled).toBe(false);
    // Backups waits for the close, so it steps back under the menu's own More options.
    expect(menuItem("action.backups")).toBeNull();
    pressMoreOptions();
    expect(menuItem("action.backups")?.disabled).toBe(true);
  });

  it("leaves the menu shut for an open waiting in the queue", () => {
    show(CLOSED, { queuedVaultIds: ["notes"], queuedOpenVaultIds: ["notes"] });
    expect(moreButton().disabled).toBe(true);
  });

  it("goes once it was asked for", () => {
    show(OPEN, { closingVaultIds: ["notes"], closeNowVaultIds: ["notes"] });
    fireEvent.click(moreButton());
    expect(menuItem("action.backups")).not.toBeNull();
    expect(closeNowItem()).toBeNull();
  });

  it("is not there on a closed vault", () => {
    show(CLOSED);
    fireEvent.click(moreButton());
    expect(menuItem("action.backups")).not.toBeNull();
    expect(closeNowItem()).toBeNull();
  });
});

describe("Import in More options", () => {
  it("is there while the vault is closed, and opens its window", () => {
    const { onOpenImportInto } = show(CLOSED);
    fireEvent.click(moreButton());
    fireEvent.click(menuItem("action.import_into")!);
    expect(onOpenImportInto).toHaveBeenCalledWith("notes");
  });

  it("is not there while the vault is open, or while other work holds it", () => {
    show(OPEN);
    fireEvent.click(moreButton());
    expect(menuItem("action.import_into")).toBeNull();
    cleanup();
    show(CLOSED, { exportingVaultIds: ["notes"] });
    fireEvent.click(moreButton());
    expect(menuItem("action.import_into")).toBeNull();
  });

  it("stays while the vault's own import runs, with Backups beside it", () => {
    show(CLOSED, { importingVaultIds: ["notes"], importIntoVaultIds: ["notes"] });
    expect(moreButton().disabled).toBe(false);
    fireEvent.click(moreButton());
    expect(menuItem("action.import_into")?.disabled).toBe(false);
    expect(menuItem("action.backups")?.disabled).toBe(false);
  });
});

describe("Settings menu", () => {
  /** The menu's entries, top to bottom. */
  function entries(): (string | null)[] {
    return screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent);
  }

  it("shows Preferences and Group, and the rest of a closed vault's entries under More options", () => {
    const { onOpenDelete, onOpenSettings } = show(CLOSED);
    fireEvent.click(settingsButton());
    const inSight = ["modal.settings.area.preferences", "modal.settings.area.group"];
    expect(entries()).toEqual([...inSight, "app.menu.more"]);
    pressMoreOptions();
    expect(entries()).toEqual([
      ...inSight,
      "modal.settings.area.password",
      "modal.settings.area.kdf",
      "modal.settings.area.storage",
      "modal.delete_vault.title",
    ]);
    // Delete vault is a window of its own, never a settings screen.
    fireEvent.click(menuItem("modal.delete_vault.title")!);
    expect(onOpenDelete).toHaveBeenCalledWith("notes");
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it("offers Reset workspace on an open vault, and no delete", () => {
    const { onOpenResetWorkspace, onOpenSettings } = show(OPEN);
    fireEvent.click(settingsButton());
    pressMoreOptions();
    expect(entries()).toEqual([
      "modal.settings.area.preferences",
      "modal.settings.area.group",
      "modal.reset_workspace.title",
    ]);
    fireEvent.click(menuItem("modal.reset_workspace.title")!);
    expect(onOpenResetWorkspace).toHaveBeenCalledWith("notes");
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it("opens the settings screen of an entry, above or under More options", () => {
    const { onOpenDelete, onOpenSettings } = show(CLOSED);
    fireEvent.click(settingsButton());
    fireEvent.click(menuItem("modal.settings.area.preferences")!);
    expect(onOpenSettings).toHaveBeenCalledWith("notes", "preferences");
    fireEvent.click(settingsButton());
    pressMoreOptions();
    fireEvent.click(menuItem("modal.settings.area.storage")!);
    expect(onOpenSettings).toHaveBeenLastCalledWith("notes", "storage");
    expect(onOpenDelete).not.toHaveBeenCalled();
  });

  it("shows Delete vault alone while the vault is being deleted", () => {
    show(CLOSED, { deletingVaultIds: ["notes"] });
    expect(settingsButton().disabled).toBe(false);
    fireEvent.click(settingsButton());
    expect(entries()).toEqual(["modal.delete_vault.title"]);
  });
});

describe("Delete now in More options", () => {
  it("is there while a delete of the vault overwrites, and asks for Delete now", () => {
    const { onDeleteWork } = show(CLOSED, {
      deletingVaultIds: ["notes"],
      overwritingDeleteVaultIds: ["notes"],
    });
    fireEvent.click(moreButton());
    fireEvent.click(menuItem("action.delete_now")!);
    expect(onDeleteWork).toHaveBeenCalledWith(CLOSED, true);
  });

  it("is there while a delete of its backups overwrites, beside Backups", () => {
    const { onDeleteWork } = show(CLOSED, {
      deletingBackupsVaultIds: ["notes"],
      overwritingDeleteVaultIds: ["notes"],
    });
    fireEvent.click(moreButton());
    expect(menuItem("action.backups")?.disabled).toBe(false);
    fireEvent.click(menuItem("action.delete_now")!);
    expect(onDeleteWork).toHaveBeenCalledWith(CLOSED, true);
  });

  it("is there for a delete that did not finish, only when its mode overwrites", () => {
    const unfinished = { ...CLOSED, session: "deleting", deleteUnfinished: true } as VaultListItem;
    show({ ...unfinished, deleteMode: "all" });
    fireEvent.click(moreButton());
    expect(menuItem("action.delete_now")).not.toBeNull();
    cleanup();
    show({ ...unfinished, deleteMode: "none" });
    fireEvent.click(moreButton());
    expect(menuItem("action.delete_now")).toBeNull();
  });

  it("is not there for a delete that overwrites nothing or waits, once asked, or otherwise", () => {
    show(CLOSED, { deletingVaultIds: ["notes"] });
    fireEvent.click(moreButton());
    expect(menuItem("action.delete_now")).toBeNull();
    cleanup();
    show(CLOSED, { deletingVaultIds: ["notes"], deleteNowVaultIds: ["notes"] });
    fireEvent.click(moreButton());
    expect(menuItem("action.delete_now")).toBeNull();
    cleanup();
    show(CLOSED);
    fireEvent.click(moreButton());
    expect(menuItem("action.delete_now")).toBeNull();
  });
});
