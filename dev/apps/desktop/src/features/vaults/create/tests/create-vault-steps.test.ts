/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  LOADING_APPEAR_DELAY_MS,
  createEmptyCreateVaultDraft,
  createVaultSourcePatch,
  type CreateVaultDraft,
  type CreateVaultStepId,
} from "@upriv/shared";
import { renderCreateVaultStep } from "../createVaultSteps";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
const generatePassword = vi.fn(async () => "Ab3!Cd4@Ef5#Gh6$Jk");
vi.mock("@/platform/services", () => ({
  useCreateVaultService: () => ({}),
  useDataFolderService: () => ({}),
  useOptionalClipboardService: () => null,
  useOptionalVaultSecurityService: () => ({ generatePassword }),
}));

const LOCK_NOTICE = "vault.create.settings_locked";

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

function sevenZip(overrides: Partial<CreateVaultDraft> = {}): CreateVaultDraft {
  return {
    ...createEmptyCreateVaultDraft([]),
    source: "import",
    importFileName: "Notes.7z",
    importFilePath: "/tmp/Notes.7z",
    displayName: "Notes",
    ...overrides,
  };
}

/** A folder core found a vault in, and nothing beside it. */
function vaultFolder(overrides: Partial<CreateVaultDraft> = {}): CreateVaultDraft {
  return sevenZip({
    importShape: "directory",
    importFileName: "Notes",
    importFilePath: "/tmp/Notes",
    importLayout: "store",
    ...overrides,
  });
}

function show(step: CreateVaultStepId, draft: CreateVaultDraft) {
  const onChange = vi.fn<(patch: Partial<CreateVaultDraft>) => void>();
  render(renderCreateVaultStep(step, { draft, errors: [], onChange }));
  return onChange;
}

function input(label: string): HTMLInputElement {
  return screen.getByLabelText(label);
}

/** A fieldset disables its controls without setting their own `disabled`. */
function isDisabled(label: string): boolean {
  return input(label).matches(":disabled");
}

function switchOn(label: string): boolean {
  return input(label).getAttribute("aria-checked") === "true";
}

describe("the .7z field locks", () => {
  afterEach(cleanup);

  it("locks the name, and says to test the password first", () => {
    show("identity", sevenZip());
    expect(screen.getByRole("status").textContent).toBe(LOCK_NOTICE);
    expect(isDisabled("vault.name.label")).toBe(true);
    expect(screen.getByText("vault.create.name_help")).toBeTruthy();
  });

  it("unlocks it once the password test passes", () => {
    show("identity", sevenZip({ archivePasswordValidated: true }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(isDisabled("vault.name.label")).toBe(false);
  });

  it("does not lock when this file's settings are turned off", () => {
    show("identity", sevenZip({ importKeepSettings: false }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(isDisabled("vault.name.label")).toBe(false);
  });

  it("does not lock another import", () => {
    show("identity", sevenZip({ importFileName: "Notes plain text.zip", importLayout: "files" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(isDisabled("vault.name.label")).toBe(false);
  });

  it("keeps the sections open and the group fields usable", () => {
    show("general", sevenZip());
    expect(screen.getByRole("status").textContent).toBe(LOCK_NOTICE);
    for (const title of [
      "modal.settings.section.kdf",
      "modal.settings.section.backup",
      "modal.settings.section.auto_close",
      "modal.settings.section.clipboard",
      "modal.settings.section.overwriting",
    ]) {
      const section = screen.getByRole("button", { name: title }) as HTMLButtonElement;
      expect(section.disabled).toBe(false);
    }
    const group = screen.getByRole("button", {
      name: "vault.group.assignment.section",
    }) as HTMLButtonElement;
    expect(group.disabled).toBe(false);
    const lockedSections = [...document.querySelectorAll("fieldset:disabled")].filter(
      (fieldset) => !fieldset.parentElement?.closest("fieldset:disabled"),
    );
    expect(lockedSections.length).toBe(5);
    expect(isDisabled("modal.settings.field.group.new_name")).toBe(false);
  });

  it("leaves the .7z's password open while settings are locked", () => {
    show("password", sevenZip());
    expect(isDisabled("vault.create.archive_password")).toBe(false);
  });

  it("says what the password test found", () => {
    show(
      "password",
      sevenZip({
        archivePasswordValidated: true,
        importCarriesSettings: true,
        archivePassword: "secret",
      }),
    );
    expect(screen.getByRole("status").textContent).toBe("vault.create.password_settings_read");
    cleanup();
    show("password", sevenZip({ archivePasswordValidated: true, archivePassword: "secret" }));
    expect(screen.getByRole("status").textContent).toBe("vault.create.password_no_settings");
  });
});

describe("the vault password of a .7z", () => {
  afterEach(cleanup);

  function choice(value: "archive" | "own"): HTMLInputElement {
    return screen.getByRole("radio", {
      name: new RegExp(`^vault\\.create\\.vault_password_${value}\\b`),
    });
  }

  it("starts on the .7z's password, with the fields of a new one dimmed", () => {
    show("password", sevenZip());
    expect(choice("archive").checked).toBe(true);
    expect(isDisabled("vault.create.password")).toBe(true);
    expect(isDisabled("vault.create.password_confirm")).toBe(true);
  });

  it("takes a password of its own when the person chooses one", () => {
    const onChange = show("password", sevenZip());
    fireEvent.click(choice("own"));
    expect(onChange).toHaveBeenCalledWith({ vaultPasswordChoice: "own" });
  });

  it("types the vault's own password without touching the .7z's test", () => {
    const onChange = show(
      "password",
      sevenZip({
        vaultPasswordChoice: "own",
        archivePassword: "file-pass",
        archivePasswordValidated: true,
      }),
    );
    expect(choice("own").checked).toBe(true);
    expect(isDisabled("vault.create.password")).toBe(false);
    fireEvent.change(input("vault.create.password"), { target: { value: "vault-pass" } });
    expect(onChange).toHaveBeenLastCalledWith({ password: "vault-pass" });
    fireEvent.change(input("vault.create.archive_password"), { target: { value: "other" } });
    expect(onChange).toHaveBeenLastCalledWith({
      archivePassword: "other",
      archivePasswordValidated: false,
      archivePasswordTestFailed: false,
      archivePasswordTestError: null,
    });
  });

  it("asks a new vault for one password and offers no choice", () => {
    show("password", { ...createEmptyCreateVaultDraft([]), source: "scratch" });
    expect(screen.queryByLabelText("vault.create.archive_password")).toBeNull();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(isDisabled("vault.create.password")).toBe(false);
  });

  it("asks only for the vault's password when the .7z has none", () => {
    show("password", sevenZip({ archivePasswordValidated: true }));
    expect(screen.getByText("vault.create.option.import_7z_no_password")).toBeTruthy();
    expect(screen.queryByLabelText("vault.create.archive_password")).toBeNull();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(isDisabled("vault.create.password")).toBe(false);
  });

  it("says after the test that the .7z holds a vault", () => {
    show(
      "password",
      sevenZip({
        archivePassword: "file-pass",
        archivePasswordValidated: true,
        importNote: "vault_in_7z",
      }),
    );
    expect(screen.getByText("vault.create.option.import_7z_vault_note")).toBeTruthy();
  });

  it("asks for none when a vault is copied as it is", () => {
    show("password", sevenZip({ importFileName: "Notes-upriv.zip", importLayout: "store" }));
    expect(screen.getByText("vault.create.password_import_copy_intro")).toBeTruthy();
    expect(screen.queryByLabelText("vault.create.password")).toBeNull();
  });
});

describe("the Overwriting section", () => {
  afterEach(cleanup);

  function mode(value: "keys" | "none" | "all"): HTMLInputElement {
    return screen.getByRole("radio", {
      name: new RegExp(`modal\\.delete_mode\\.${value}\\.title`),
    });
  }

  it("sits on the General step after Clipboard, on the defaults, open", () => {
    show("general", createEmptyCreateVaultDraft([]));
    const titles = screen
      .getAllByRole("button")
      .map((button) => button.textContent ?? "")
      .filter((text) => text.startsWith("modal.settings.section."));
    expect(titles.indexOf("modal.settings.section.clipboard")).toBe(
      titles.indexOf("modal.settings.section.auto_close") + 1,
    );
    expect(titles.indexOf("modal.settings.section.overwriting")).toBe(
      titles.indexOf("modal.settings.section.clipboard") + 1,
    );
    expect(mode("keys").checked).toBe(true);
    const sizes = screen.getByRole("switch", { name: "modal.settings.field.hide_sizes.title" });
    expect(sizes.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText("modal.settings.field.overwrite.plain_note")).toBeNull();
  });

  it("puts the choices into the draft's security, keeping its other fields", () => {
    const draft = createEmptyCreateVaultDraft([]);
    const onChange = show("general", draft);
    fireEvent.click(mode("all"));
    expect(onChange).toHaveBeenLastCalledWith({
      security: { ...draft.security, overwrite: "all" },
    });
    fireEvent.click(screen.getByRole("switch", { name: "modal.settings.field.hide_sizes.title" }));
    expect(onChange).toHaveBeenLastCalledWith({
      security: { ...draft.security, hide_sizes: false },
    });
  });

  it("shows a carried setting, and the plain-text line for a plain-text vault", () => {
    const empty = createEmptyCreateVaultDraft([]);
    show("general", {
      ...empty,
      storage: { mode: "plain_text", plain_files: "chosen" },
      security: { ...empty.security, overwrite: "none", hide_sizes: false },
    });
    expect(mode("none").checked).toBe(true);
    const sizes = screen.getByRole("switch", { name: "modal.settings.field.hide_sizes.title" });
    expect(sizes.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("modal.settings.field.overwrite.plain_note")).toBeTruthy();
  });
});

describe("the import switches", () => {
  afterEach(cleanup);

  it("offers both on a .7z, on by default", () => {
    const onChange = show("source", sevenZip());
    expect(switchOn("vault.create.keep_workspace")).toBe(true);
    fireEvent.click(input("vault.create.keep_settings"));
    expect(onChange).toHaveBeenCalledWith({ importKeepSettings: false });
  });

  it("offers on a .zip only what it carries", () => {
    show(
      "source",
      sevenZip({
        importFileName: "Notes plain text.zip",
        importLayout: "files",
        importCarriesWorkspace: true,
      }),
    );
    expect(switchOn("vault.create.keep_workspace")).toBe(true);
    expect(screen.queryByLabelText("vault.create.keep_settings")).toBeNull();
  });

  it("offers nothing on an encrypted vault zip", () => {
    show("source", sevenZip({ importFileName: "Notes.zip", importLayout: "store" }));
    expect(screen.queryByLabelText("vault.create.keep_workspace")).toBeNull();
    expect(screen.queryByLabelText("vault.create.keep_settings")).toBeNull();
    expect(screen.queryByLabelText("vault.create.keep_backups")).toBeNull();
  });

  it("offers the backups an encrypted vault zip carries, on by default", () => {
    const onChange = show(
      "source",
      sevenZip({ importFileName: "Notes.zip", importLayout: "store", importBackupCount: 2 }),
    );
    expect(switchOn("vault.create.keep_backups")).toBe(true);
    fireEvent.click(input("vault.create.keep_backups"));
    expect(onChange).toHaveBeenCalledWith({ importKeepBackups: false });
  });

  it("offers Import only the vault where something else is beside it, on by default", () => {
    const onChange = show("source", vaultFolder({ importOtherItems: 3 }));
    expect(switchOn("vault.create.vault_only")).toBe(true);
    expect(screen.getByText("vault.create.vault_only_hint")).toBeTruthy();
    fireEvent.click(input("vault.create.vault_only"));
    expect(onChange).toHaveBeenCalledWith({
      importVaultOnly: false,
      password: "",
      passwordConfirm: "",
    });
    cleanup();
    show("source", vaultFolder({ importOtherItems: 1 }));
    expect(screen.getByText("vault.create.vault_only_hint_one")).toBeTruthy();
    cleanup();
    show("source", vaultFolder());
    expect(screen.queryByLabelText("vault.create.vault_only")).toBeNull();
  });
});

describe("what was chosen", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("says that a folder is a vault, or that its files are encrypted into the new one", () => {
    show("source", vaultFolder());
    expect(screen.getByText("vault.create.option.import_vault_plain_note")).toBeTruthy();
    expect(screen.queryByText("vault.create.option.import_folder_note")).toBeNull();
    cleanup();
    show("source", vaultFolder({ importLayout: "files", importNote: "several_vaults" }));
    expect(screen.getByText("vault.create.option.import_folder_note").getAttribute("role")).toBe(
      "status",
    );
    expect(
      screen.getByText("vault.create.option.import_several_vaults_note").getAttribute("role"),
    ).toBe("alert");
  });

  it("says it is checking once that takes a moment", () => {
    vi.useFakeTimers();
    show("source", vaultFolder({ importLayout: null }));
    expect(screen.queryByText("vault.create.error.import_pending")).toBeNull();
    act(() => void vi.advanceTimersByTime(LOADING_APPEAR_DELAY_MS));
    expect(screen.getByText("vault.create.error.import_pending")).toBeTruthy();
  });

  it("starts the other source with nothing chosen, and leaves the one in use alone", () => {
    const onChange = show("source", vaultFolder());
    fireEvent.click(screen.getByRole("radio", { name: /^vault\.create\.option\.import\b/ }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: /^vault\.create\.option\.scratch\b/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(createVaultSourcePatch("scratch"));
  });

  it("says the storage is the copied vault's only for a copied vault", () => {
    show("advanced", vaultFolder());
    fireEvent.click(screen.getByRole("button", { name: "modal.settings.section.storage" }));
    expect(screen.getByText("vault.create.storage_copied")).toBeTruthy();
    cleanup();
    show("advanced", vaultFolder({ importLayout: null }));
    fireEvent.click(screen.getByRole("button", { name: "modal.settings.section.storage" }));
    expect(screen.queryByText("vault.create.storage_copied")).toBeNull();
  });
});

describe("password generation and clipboard settings", () => {
  afterEach(cleanup);

  it("generates an 18-character vault password into the main field only and reveals it", async () => {
    generatePassword.mockClear();
    const draft = {
      ...createEmptyCreateVaultDraft([]),
      source: "scratch" as const,
      displayName: "Notes",
      passwordConfirm: "previous-confirm",
    };
    const onChange = show("password", draft);
    fireEvent.click(screen.getByRole("button", { name: "action.generate_password_label" }));
    await waitFor(() => expect(generatePassword).toHaveBeenCalledWith(18));
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        password: "Ab3!Cd4@Ef5#Gh6$Jk",
        passwordConfirm: "",
      }),
    );
    expect(input("vault.create.password").type).toBe("text");
  });

  it("renders the clipboard section on General and lets the user toggle timed clearing", () => {
    const draft = createEmptyCreateVaultDraft([]);
    const onChange = show("general", draft);
    expect(switchOn("modal.settings.field.clipboard.enabled")).toBe(true);
    expect(screen.getByText("modal.settings.field.clipboard.limitations")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "modal.settings.field.clipboard.enabled" }));
    expect(onChange).toHaveBeenCalledWith({
      clipboard: { ...draft.clipboard, enabled: false },
    });
  });
});
