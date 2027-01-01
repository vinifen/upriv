/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ComponentProps } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROW_ARM_CONFIRM_AFTER_MS,
  RpcError,
  VAULT_ERROR_CODES,
  createDefaultAppSettings,
  type BackupFolderReader,
  type TakenVaultName,
  type VaultListItem,
  type VaultRenameResult,
  type VaultService,
  type VaultSettings,
} from "@upriv/shared";
import { backupEntry, backupFolderCalls, defaultFolder, heldFolder } from "@/lib/tests/backupStubs";
import { VaultSettingsModal } from "../VaultSettingsModal";

const fuseInstall = vi.fn<() => Promise<boolean>>();
vi.mock("@/lib/invoke", async (original) => ({
  ...(await original<typeof import("@/lib/invoke")>()),
  isElectronRenderer: () => true,
}));
vi.mock("@/lib/rpc", async (original) => ({
  ...(await original<typeof import("@/lib/rpc")>()),
  rpcFuseStatus: async () => ({ applicable: true, installed: false }),
  rpcFuseInstall: () => fuseInstall(),
}));

const DEVICE = "a".repeat(32);
const USB = "/media/usb/upriv-backups/notes";
const RENAMED: VaultRenameResult = {
  id: "work",
  previousId: "notes",
  displayName: "Work",
  idChanged: true,
  backupsWaiting: [USB],
};
const rename = vi.fn<VaultService["rename"]>();
const registerSettings = vi.fn<VaultService["registerSettings"]>();
const backupCalls = backupFolderCalls([
  heldFolder({ folder: "f1", path: USB, name: "", device: { id: DEVICE, system: "linux" } }, [
    backupEntry("20260101000000"),
    backupEntry("20260102000000", { onRecord: false }),
  ]),
  defaultFolder([]),
]);
const readFolders = vi.fn(backupCalls.folders);
const context = {
  settings: createDefaultAppSettings(),
  showHiddenVaultsSession: false,
  reloadSettings: vi.fn(async () => undefined),
};

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.name ? `${key}:${params.name}` : key,
    locale: "en",
  }),
}));
vi.mock("@/features/app/settings", () => ({
  useAppSettingsContext: () => context,
  useOptionalPasswordSettings: () => context.settings.passwords,
}));
vi.mock("@/platform/services", () => {
  const vault = {
    canPersistSettings: true,
    getSettings: async (id: string) => (id === RENAMED.id ? RENAMED_SETTINGS : SETTINGS),
    registerSettings: (id: string, settings: VaultSettings) => registerSettings(id, settings),
    rename: (id: string, name: string) => rename(id, name),
  };
  const device = { info: async () => ({ id: DEVICE, system: "linux" }) };
  const backups: BackupFolderReader = {
    folders: (id) => readFolders(id),
    folderInUse: (id) => backupCalls.folderInUse(id),
    listFolder: (id, folder) => backupCalls.listFolder(id, folder),
  };
  const none = { resolve: async () => ({ status: "found", rootPath: "/data/Upriv" }) };
  const folders = {
    session: async () => null,
    status: async () => ({ state: "ok", details: null }),
  };
  return {
    useFolderListService: () => folders,
    useVaultService: () => vault,
    useBackupService: () => backups,
    useDeviceService: () => device,
    useDataFolderService: () => none,
    useOptionalClipboardService: () => null,
    useOptionalVaultSecurityService: () => null,
  };
});

const SETTINGS: VaultSettings = {
  vault: { id: "notes", display_name: "Notes", order: 1, hidden: false },
  storage: { mode: "encrypted", plain_files: "chosen" },
  unlocked_folder: { when_encrypted: "inherit", confirm_changes: true, devices: {} },
  backup: {
    enabled: true,
    retention: "keep_last",
    keep_last: 1,
    skip_unchanged: true,
    keep_current: true,
    devices: {},
  },
  security: { overwrite: "keys", hide_sizes: true },
  auto_close: { enabled: false, idle_minutes: 15, when_busy: "wait" },
  clipboard: { enabled: true, clear_minutes: 2 },
  file_manager: { confirm_delete: true, confirm_suspicious_links: true },
  seven_zip: { encrypt_file_names: true, compression: "none" },
};

const RENAMED_SETTINGS: VaultSettings = {
  ...SETTINGS,
  vault: { ...SETTINGS.vault, id: RENAMED.id, display_name: RENAMED.displayName },
};

const NOTES: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
};

/** The window open on a screen, with what a test changes. */
function windowProps(
  change: Partial<ComponentProps<typeof VaultSettingsModal>> = {},
): ComponentProps<typeof VaultSettingsModal> {
  return {
    vault: NOTES,
    area: "general",
    pipeline: { queuedVaultIds: [] },
    groups: [],
    takenNames: [],
    onSaved: vi.fn(),
    onRenamed: vi.fn(),
    onPersistBusyChange: vi.fn(),
    onCommitGroupAssignment: vi.fn(),
    passwordChange: { job: null, outcome: null },
    kdfChange: { job: null, outcome: null },
    storageChange: { job: null, outcome: null },
    onNotice: vi.fn(),
    onClose: vi.fn(),
    ...change,
  };
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const saveButton = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: /^action\.saved?$/ });
const nameInput = () => screen.getByDisplayValue(/^(Notes|Work)$/) as HTMLInputElement;

/** Open the window, name the vault Work, and press Save; the rename answers when the test says. */
async function saveNewName(beforeSave?: () => Promise<void>) {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  rename.mockReturnValueOnce(
    new Promise((done, fail) => {
      resolve = () => done(RENAMED);
      reject = fail;
    }),
  );
  const props = windowProps();
  const view = render(createElement(VaultSettingsModal, props));
  fireEvent.click(
    await screen.findByRole("button", { name: "modal.vault_settings.section.vault" }),
  );
  fireEvent.change(nameInput(), { target: { value: "Work" } });
  await beforeSave?.();
  press("action.save");
  await waitFor(() => expect(rename).toHaveBeenCalledWith("notes", "Work"));
  return {
    ...props,
    hide: () => view.rerender(createElement(VaultSettingsModal, { ...props, area: null })),
    show: () => view.rerender(createElement(VaultSettingsModal, props)),
    resolve: () => act(async () => resolve()),
    reject: (error: unknown = new Error("no")) => act(async () => reject(error)),
  };
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  rename.mockReset();
  registerSettings.mockReset();
});
afterEach(cleanup);

describe("VaultSettingsModal", () => {
  it("keeps a saved On when FUSE is unavailable without starting installation", async () => {
    const saved = SETTINGS.unlocked_folder.when_encrypted;
    SETTINGS.unlocked_folder.when_encrypted = "on";
    fuseInstall.mockClear();
    try {
      render(createElement(VaultSettingsModal, windowProps()));
      fireEvent.click(
        await screen.findByRole("button", { name: "modal.vault_settings.section.unlocked_folder" }),
      );
      const on = screen.getByRole<HTMLInputElement>("radio", { name: /when_encrypted.on/ });
      const install = await screen.findByRole("button", {
        name: "modal.app_settings.action.install_fuse",
      });
      expect(on.checked).toBe(true);
      expect(install.matches(":disabled")).toBe(false);
      expect(fuseInstall).not.toHaveBeenCalled();
      expect(SETTINGS.unlocked_folder.when_encrypted).toBe("on");
    } finally {
      SETTINGS.unlocked_folder.when_encrypted = saved;
    }
  });

  it("waits for Install when the vault explicitly selects On", async () => {
    fuseInstall.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(true);
    render(createElement(VaultSettingsModal, windowProps()));
    fireEvent.click(
      await screen.findByRole("button", { name: "modal.vault_settings.section.unlocked_folder" }),
    );
    const on = screen.getByRole<HTMLInputElement>("radio", { name: /when_encrypted.on/ });
    fireEvent.click(on);
    expect(on.checked).toBe(true);
    expect(fuseInstall).not.toHaveBeenCalled();
    await act(async () => press("modal.app_settings.action.install_fuse"));
    expect(screen.getByRole("alert").textContent).toBe("unlocked_folder.driver.fuse_unavailable");
    await act(async () => press("modal.app_settings.action.install_fuse"));
    expect(fuseInstall).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("unlocked_folder.driver.fuse_missing")).toBeNull();
  });

  it("stays open once one press saved the settings, and its button says so until an edit", async () => {
    const { onClose, onNotice, onSaved, resolve } = await saveNewName();
    const fields = nameInput().closest("[aria-busy]")!;
    expect(fields.hasAttribute("inert")).toBe(true);
    expect(saveButton().disabled).toBe(true);
    await resolve();
    expect(onSaved).toHaveBeenCalledWith("notes", expect.objectContaining({ id: "work" }));
    expect(saveButton().textContent).toBe("action.saved");
    expect(fields.hasAttribute("inert")).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();

    fireEvent.change(nameInput(), { target: { value: "Notes" } });
    expect(saveButton().textContent).toBe("action.save");
  });

  it("says in a toast that it saved when it closed meanwhile", async () => {
    const { onNotice, hide, resolve } = await saveNewName();
    hide();
    await resolve();
    expect(onNotice).toHaveBeenCalledExactlyOnceWith("toast.settings_saved_for:Work");
  });

  it("asks before it drops unsaved edits", async () => {
    const props = windowProps();
    render(createElement(VaultSettingsModal, props));
    fireEvent.click(
      await screen.findByRole("button", { name: "modal.vault_settings.section.vault" }),
    );
    fireEvent.change(nameInput(), { target: { value: "Work" } });
    press("action.close");
    expect(props.onClose).not.toHaveBeenCalled();
    press("modal.unsaved.keep_editing");
    expect(nameInput().value).toBe("Work");
    press("action.close");
    press("modal.unsaved.discard");
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("hands the rename over once it lands, and leaves the other backups by default", async () => {
    const { onRenamed, resolve } = await saveNewName();
    expect(onRenamed).not.toHaveBeenCalled();
    await resolve();
    expect(onRenamed).toHaveBeenCalledExactlyOnceWith(RENAMED, false);
  });

  it("takes the backups not on record here too when the person says so", async () => {
    const { onRenamed, resolve } = await saveNewName(async () => {
      const field = "modal.vault_settings.field.vault";
      fireEvent.click(await screen.findByRole("switch", { name: `${field}.take_others` }));
    });
    await resolve();
    expect(onRenamed).toHaveBeenCalledExactlyOnceWith(RENAMED, true);
  });

  it("looks for other backups only once the name is another folder's", async () => {
    readFolders.mockClear();
    render(createElement(VaultSettingsModal, windowProps()));
    fireEvent.click(
      await screen.findByRole("button", { name: "modal.vault_settings.section.vault" }),
    );
    fireEvent.change(nameInput(), { target: { value: "NOTES" } });
    expect(readFolders).not.toHaveBeenCalled();
    fireEvent.change(screen.getByDisplayValue("NOTES"), { target: { value: "Work" } });
    await waitFor(() => expect(readFolders).toHaveBeenCalledExactlyOnceWith("notes"));
  });

  it("stays with the reason and what was typed when it fails, until an edit", async () => {
    const { onClose, onNotice, reject } = await saveNewName();
    await reject();
    expect(screen.getByRole("alert").textContent).toBe("error.settings_save_failed");
    expect(nameInput().value).toBe("Work");
    expect(onClose).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
    fireEvent.change(nameInput(), { target: { value: "Notes" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaves only what did not save as unsaved", async () => {
    registerSettings.mockRejectedValueOnce(new Error("no"));
    const { onRenamed, onSaved, resolve } = await saveNewName(async () => {
      fireEvent.click(
        screen.getByRole("switch", { name: "modal.vault_settings.field.vault.hidden" }),
      );
    });
    await resolve();
    expect(screen.getByRole("alert").textContent).toBe("error.settings_save_failed");
    expect(onRenamed).toHaveBeenCalledOnce();
    expect(onSaved).toHaveBeenCalledOnce();

    // The name is the vault's: the next press sends only the settings.
    registerSettings.mockResolvedValueOnce({ unchangedVaults: [], unchangedNames: [] });
    press("action.save");
    await waitFor(() => expect(saveButton().textContent).toBe("action.saved"));
    expect(rename).toHaveBeenCalledOnce();
    expect(registerSettings).toHaveBeenLastCalledWith(
      "work",
      expect.objectContaining({
        vault: expect.objectContaining({ id: "work", display_name: "Work", hidden: true }),
      }),
    );
  });

  it("says as it is typed why the vault cannot take the name, and does not save", async () => {
    const takenNames: TakenVaultName[] = [
      { id: "notes", reason: "vault", vault: "Notes" },
      { id: "work", reason: "backups_folder" },
    ];
    render(createElement(VaultSettingsModal, windowProps({ takenNames })));
    fireEvent.click(
      await screen.findByRole("button", { name: "modal.vault_settings.section.vault" }),
    );
    const field = nameInput();
    fireEvent.change(field, { target: { value: "Work" } });
    expect(screen.getByRole("alert").textContent).toBe("vault.name.taken_by_backups_folder:work");
    expect(saveButton().disabled).toBe(true);
    // Its own name, written another way, is no other vault's.
    fireEvent.change(field, { target: { value: "NOTES" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says what core found holding the name when the list had not said it", async () => {
    const { reject } = await saveNewName();
    const holder: TakenVaultName = { id: "work", reason: "backups_folder" };
    await reject(new RpcError(VAULT_ERROR_CODES.VAULT_NAME_TAKEN, "taken", holder));
    expect(screen.getByRole("alert").textContent).toBe("vault.name.taken_by_backups_folder:work");
  });

  it("closes while it saves, and the toast says how it ended", async () => {
    const { onClose, onNotice, hide, reject } = await saveNewName();
    press("action.close");
    expect(onClose).toHaveBeenCalledOnce();
    hide();
    await reject();
    expect(onNotice).toHaveBeenCalledExactlyOnceWith("error.settings_save_failed");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows a failed save again, with what was typed, once it opens again", async () => {
    const { hide, show, reject } = await saveNewName();
    hide();
    await reject();
    show();
    expect((await screen.findByRole("alert")).textContent).toBe("error.settings_save_failed");
    press("modal.vault_settings.section.vault");
    await act(async () => undefined);
    expect(nameInput().value).toBe("Work");
  });

  it("asks for a second press to change the password, on a button that says so", async () => {
    const onChangePassword = vi.fn(() => true);
    render(
      createElement(
        VaultSettingsModal,
        windowProps({
          area: "password",
          passwordChange: { job: null, outcome: null, change: onChangePassword },
        }),
      ),
    );
    await screen.findByLabelText("vault.change_password.current");
    expect(screen.getByText("warning.password_loss")).toBeDefined();
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const type = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type("vault.change_password.current", "a lantern on the far shore");
    type("vault.change_password.new", "password1");
    type("vault.change_password.confirm", "password1");
    // The current password's field says its spaces.
    expect(screen.getAllByText("password_space.inner")).toHaveLength(1);
    type("vault.change_password.new", "quiet river");
    type("vault.change_password.confirm", "quiet river");
    expect(screen.getAllByText("password_space.inner")).toHaveLength(2);
    type("vault.change_password.new", "password1");
    type("vault.change_password.confirm", "password1");
    const weak = "password_weakness.common";
    expect(screen.getAllByText(weak)).toHaveLength(1);

    press("vault.change_password.submit");
    expect(screen.queryByRole("button", { name: "vault.change_password.submit" })).toBeNull();
    expect(screen.getAllByText(weak)).toHaveLength(2);

    // The second half of a double press confirms nothing.
    now.mockReturnValue(10_000 + ROW_ARM_CONFIRM_AFTER_MS - 1);
    press("modal.vault_settings.change_confirm_action");
    expect(onChangePassword).not.toHaveBeenCalled();

    now.mockReturnValue(10_000 + ROW_ARM_CONFIRM_AFTER_MS);
    press("modal.vault_settings.change_confirm_action");
    expect(onChangePassword).toHaveBeenCalledExactlyOnceWith("notes", {
      currentPassword: "a lantern on the far shore",
      newPassword: "password1",
      backUpFirst: true,
    });
    now.mockRestore();
  });

  it("warns that a lower unlock effort makes the vault less secure, and asks twice", async () => {
    const onChangeKdf = vi.fn(() => true);
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    render(
      createElement(
        VaultSettingsModal,
        windowProps({
          vault: { ...NOTES, kdf: { memoryMib: 256, passes: 8 } },
          area: "kdf",
          kdfChange: { job: null, outcome: null, change: onChangeKdf },
        }),
      ),
    );
    fireEvent.change(await screen.findByLabelText("vault.change_kdf.current"), {
      target: { value: "a lantern on the far shore" },
    });
    const risk = "vault.change_kdf.downgrade_warn";
    const choose = (value: string) => fireEvent.click(screen.getByDisplayValue(value));
    choose("1024");
    press("vault.change_kdf.submit");
    expect(screen.queryByText(risk)).toBeNull();

    choose("128");
    expect(screen.getAllByText(risk)).toHaveLength(1);
    press("vault.change_kdf.submit");
    expect(screen.getAllByText(risk)).toHaveLength(2);
    expect(onChangeKdf).not.toHaveBeenCalled();

    now.mockReturnValue(10_000 + ROW_ARM_CONFIRM_AFTER_MS);
    press("modal.vault_settings.change_confirm_action");
    expect(onChangeKdf).toHaveBeenCalledExactlyOnceWith("notes", "a lantern on the far shore", {
      memoryMib: 128,
      passes: 8,
    });
    now.mockRestore();
  });

  it("holds Save for a backup folder that is the data folder, or inside its upriv-backups", async () => {
    render(createElement(VaultSettingsModal, windowProps()));
    fireEvent.click(
      await screen.findByRole("button", { name: "modal.vault_settings.section.backup" }),
    );
    press("folder_list.action.add");
    const path = screen.getByLabelText("folder_list.field.path");
    const save = screen.getByRole<HTMLButtonElement>("button", {
      name: "action.save",
    });
    const refused = [
      ["/data/Upriv", "duplicate"],
      ["/data/Upriv/upriv-backups", "duplicate"],
      ["/data/Upriv/upriv-backups/notes", "inside_upriv_folder:upriv-backups"],
    ];
    for (const [typed, problem] of refused) {
      fireEvent.change(path, { target: { value: typed } });
      expect(await screen.findByText(`folder_list.problem.${problem}`), typed).toBeDefined();
      expect(save.disabled, typed).toBe(true);
    }
    fireEvent.change(path, { target: { value: "/mnt/usb" } });
    expect(save.disabled).toBe(false);
  });

  it("goes from field to field with Enter, then to the change", async () => {
    render(
      createElement(
        VaultSettingsModal,
        windowProps({
          area: "password",
          passwordChange: { job: null, outcome: null, change: vi.fn(() => true) },
        }),
      ),
    );
    const current = await screen.findByLabelText("vault.change_password.current");
    const next = screen.getByLabelText("vault.change_password.new");
    const confirm = screen.getByLabelText("vault.change_password.confirm");
    const enter = (field: HTMLElement) => fireEvent.keyDown(field, { key: "Enter" });
    const type = (field: HTMLElement, value: string) =>
      fireEvent.change(field, { target: { value } });

    expect(document.activeElement).toBe(current);
    enter(current);
    expect(document.activeElement).toBe(current);
    type(current, "a lantern on the far shore");
    enter(current);
    expect(document.activeElement).toBe(next);
    type(next, "quiet river stones");
    enter(next);
    expect(document.activeElement).toBe(confirm);
    // Nothing to confirm while the two differ.
    enter(confirm);
    expect(screen.queryByText("modal.vault_settings.change_confirm_action")).toBeNull();
    type(confirm, "quiet river stones");
    enter(confirm);
    expect(screen.getByText("modal.vault_settings.change_confirm_action")).toBeDefined();
  });
});
