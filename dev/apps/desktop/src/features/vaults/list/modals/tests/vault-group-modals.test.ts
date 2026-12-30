/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { VaultGroup } from "@upriv/shared";
import { VaultGroupDeleteModal } from "../VaultGroupDeleteModal";
import { VaultGroupSettingsModal } from "../VaultGroupSettingsModal";
import { VaultGroupsModal } from "../VaultGroupsModal";

const appSettings = {
  settingsOnDisk: true,
  reportDataFolderIntegrityFailure: vi.fn(async () => undefined),
};

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.name ? `${key}:${params.name}` : key,
  }),
}));
vi.mock("@/features/app/settings", () => ({ useAppSettingsContext: () => appSettings }));

const WORK: VaultGroup = {
  id: "work",
  displayName: "Work",
  order: 0,
  collapsed: false,
  hidden: false,
  vaults: [],
  vaultSort: "order",
  vaultSortDirection: "asc",
};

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
  vi.clearAllMocks();
});

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const settle = () => act(async () => undefined);

describe("VaultGroupsModal", () => {
  function show(onCreateGroup: () => Promise<void>) {
    const props = {
      open: true,
      vaults: [],
      groups: [],
      onCreateGroup: vi.fn(onCreateGroup),
      onClose: vi.fn(),
      onNotice: vi.fn(),
    };
    render(createElement(VaultGroupsModal, props));
    fireEvent.change(nameInput(), { target: { value: "Work" } });
    press("modal.vault_settings.save");
    press("modal.vault_settings.save_confirm_action");
    return props;
  }
  const nameInput = () => screen.getAllByRole("textbox")[0] as HTMLInputElement;

  it("closes with a toast once the group is made", async () => {
    const { onCreateGroup, onClose, onNotice } = show(async () => undefined);
    await settle();
    expect(onCreateGroup).toHaveBeenCalledWith("Work", [], false);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNotice).toHaveBeenCalledWith("toast.group_created:Work");
  });

  it("stays with the reason and the form when it fails, until the form changes", async () => {
    const { onClose } = show(() => Promise.reject(new Error("no")));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("error.settings_save_failed");
    expect(nameInput().value).toBe("Work");
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(nameInput(), { target: { value: "Work 2" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes while it saves, with no question", () => {
    const { onClose } = show(() => new Promise(() => undefined));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText("modal.vault_settings.discard_confirm")).toBeNull();
  });
});

describe("VaultGroupSettingsModal", () => {
  function show(onSave: () => Promise<void>) {
    const props = {
      groupId: "work",
      group: WORK,
      vaults: [],
      groups: [WORK],
      onSave: vi.fn(onSave),
      onClose: vi.fn(),
      onNotice: vi.fn(),
    };
    render(createElement(VaultGroupSettingsModal, props));
    press("vault.group.settings.save");
    return props;
  }

  it("closes with a toast once saved", async () => {
    const { onClose, onNotice } = show(async () => undefined);
    await settle();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNotice).toHaveBeenCalledWith("toast.group_saved:Work");
  });

  it("stays with the reason when it fails", async () => {
    const { onClose } = show(() => Promise.reject(new Error("no")));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("error.unexpected");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("can be closed while it saves", () => {
    const { onClose } = show(() => new Promise(() => undefined));
    press("action.cancel");
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("VaultGroupDeleteModal", () => {
  function show(onDelete: () => Promise<void>) {
    const props = {
      groupId: "work",
      group: WORK as VaultGroup | null,
      onDelete: vi.fn(onDelete),
      onClose: vi.fn(),
      onNotice: vi.fn(),
    };
    const view = render(createElement(VaultGroupDeleteModal, props));
    press("vault.group.settings.delete");
    return {
      ...props,
      rerender: () =>
        view.rerender(createElement(VaultGroupDeleteModal, { ...props, group: null })),
    };
  }

  it("closes with a toast, also when the group leaves the list first", async () => {
    let land!: () => void;
    const { onClose, onNotice, rerender } = show(() => new Promise((resolve) => (land = resolve)));
    rerender();
    await act(async () => land());
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNotice).toHaveBeenCalledWith("toast.group_deleted:Work");
  });

  it("stays with the reason when it fails", async () => {
    const { onClose } = show(() => Promise.reject(new Error("no")));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("error.unexpected");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("can be closed while it deletes", () => {
    const { onClose } = show(() => new Promise(() => undefined));
    press("action.cancel");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
