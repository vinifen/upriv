/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEmptyCreateVaultDraft,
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
    show("identity", sevenZip({ importFileName: "Notes plain text.zip", zipLayout: "files" }));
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
        zipLayout: "files",
        importCarriesWorkspace: true,
      }),
    );
    expect(switchOn("vault.create.keep_workspace")).toBe(true);
    expect(screen.queryByLabelText("vault.create.keep_settings")).toBeNull();
  });

  it("offers the folder lists off on a .7z, and holds them off while its settings stay out", () => {
    const onChange = show("source", sevenZip());
    expect(switchOn("vault.create.keep_folder_lists")).toBe(false);
    fireEvent.click(input("vault.create.keep_folder_lists"));
    expect(onChange).toHaveBeenCalledWith({ importKeepFolderLists: true });
    cleanup();

    show("source", sevenZip({ importKeepSettings: false, importKeepFolderLists: true }));
    expect(switchOn("vault.create.keep_folder_lists")).toBe(false);
    expect(isDisabled("vault.create.keep_folder_lists")).toBe(true);
  });

  it("offers the folder lists on an encrypted vault zip only when it carries some", () => {
    show(
      "source",
      sevenZip({ importFileName: "Notes.zip", zipLayout: "store", importCarriesFolderLists: true }),
    );
    expect(switchOn("vault.create.keep_folder_lists")).toBe(false);
  });

  it("offers nothing on an encrypted vault zip", () => {
    show("source", sevenZip({ importFileName: "Notes.zip", zipLayout: "store" }));
    expect(screen.queryByLabelText("vault.create.keep_workspace")).toBeNull();
    expect(screen.queryByLabelText("vault.create.keep_settings")).toBeNull();
    expect(screen.queryByLabelText("vault.create.keep_folder_lists")).toBeNull();
    expect(screen.queryByLabelText("vault.create.keep_backups")).toBeNull();
  });

  it("offers the backups an encrypted vault zip carries, on by default", () => {
    const onChange = show(
      "source",
      sevenZip({ importFileName: "Notes.zip", zipLayout: "store", importBackupCount: 2 }),
    );
    expect(switchOn("vault.create.keep_backups")).toBe(true);
    fireEvent.click(input("vault.create.keep_backups"));
    expect(onChange).toHaveBeenCalledWith({ importKeepBackups: false });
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
