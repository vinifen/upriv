/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BackupService,
  ROW_ARM_CONFIRM_AFTER_MS,
  type VaultExportRequest,
  type VaultExportRun,
  type VaultListItem,
  type WindowFailure,
} from "@upriv/shared";
import { backupPreviewRow } from "@/lib/tests/backupStubs";
import { pressStop } from "@/lib/tests/pressStop";
import { useVaultExportFolders } from "../../hooks/useVaultExportFolders";
import { ExportVaultModal } from "../ExportVaultModal";

const pickFolder = vi.fn<(initial: string | null, title: string) => Promise<string | null>>();

// The same service objects on every render, as the app's context gives them.
const services = vi.hoisted(() => ({
  dataFolder: {} as { pickFolder?: unknown },
  backups: { preview: vi.fn<BackupService["preview"]>() },
  vault: {
    getSettings: async () => null,
    exportCapabilities: async () => ({ sevenZip: true }),
  },
  vaultSecurity: {
    generatePassword: vi.fn(async () => "Ab3!Cd4@Ef5#Gh6$Jk7%"),
  },
  toast: { showError: () => {} },
}));
services.dataFolder.pickFolder = pickFolder;

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/hooks/useErrorToast", () => ({ useErrorToast: () => services.toast }));
vi.mock("@/platform/services", () => ({
  useBackupService: () => services.backups,
  useDataFolderService: () => services.dataFolder,
  useVaultService: () => services.vault,
  useOptionalClipboardService: () => null,
  useOptionalVaultSecurityService: () => services.vaultSecurity,
}));

const vault: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
};

const ZIP_TITLE = "vault.export.option.store_zip";
const SEVEN_ZIP_TITLE = "vault.export.option.seven_zip";
const PLAIN_TITLE = "vault.export.option.plain_zip";
const PASSWORD_LABEL = "vault.export.dialog.vault_password";
const ARCHIVE_SAME = "vault.export.dialog.seven_zip_archive_same";
const ARCHIVE_OWN = "vault.export.dialog.seven_zip_archive_own";
const ARCHIVE_NONE = "vault.export.dialog.seven_zip_archive_none";
const INSECURE = "modal.vault_settings.badge.insecure";
const STRONG_PASSWORD = "the quiet river behind us";
const ENCRYPT_NAMES = "modal.vault_settings.field.seven_zip.encrypt_file_names_label";

interface HarnessProps {
  onConfirm: (request: VaultExportRequest, dir: string) => void;
  onStop?: () => void;
  onClearFailure?: () => void;
  running?: VaultExportRun | null;
  failure?: WindowFailure;
}

const NO_FAILURE: WindowFailure = { passwordError: null, reason: null };
const REFUSED: WindowFailure = { passwordError: "error.wrong_password", reason: null };

/** The window with the folders the vault list keeps. */
function Harness({
  onConfirm,
  onStop = () => {},
  onClearFailure = () => {},
  running,
  failure = NO_FAILURE,
}: HarnessProps) {
  const folders = useVaultExportFolders();
  return createElement(ExportVaultModal, {
    vault,
    open: true,
    running,
    failure,
    onClearFailure,
    folders,
    onClose: () => {},
    onConfirm,
    onStop,
  });
}

function show(props: Omit<HarnessProps, "onConfirm"> = {}) {
  const onConfirm = vi.fn<(request: VaultExportRequest, dir: string) => void>();
  render(createElement(Harness, { onConfirm, ...props }));
  return onConfirm;
}

async function capabilitiesLoaded() {
  await waitFor(() => expect(screen.getByText("vault.export.option.seven_zip_desc")).toBeDefined());
}

function card(title: string): HTMLElement {
  const label = screen.getByText(title).closest("label");
  if (!label) throw new Error(`no card for ${title}`);
  return label;
}

function radio(title: string): HTMLInputElement {
  const input = card(title).querySelector<HTMLInputElement>('input[type="radio"]');
  if (!input) throw new Error(`no radio for ${title}`);
  return input;
}

function exportButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "vault.export.dialog.confirm" });
}

/** Export as it reads once it asks for the second press. */
function confirmButton(): HTMLButtonElement | null {
  return screen.queryByRole("button", { name: "vault.export.dialog.confirm_again" });
}

/** Both presses of an insecure export, the second one late enough to count. */
function exportInsecure() {
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  fireEvent.click(exportButton());
  now.mockReturnValue(10_000 + ROW_ARM_CONFIRM_AFTER_MS);
  fireEvent.click(confirmButton()!);
  now.mockRestore();
}

/** The `.zip` folder field, then the `.7z` one, then the plain-text one. */
function folderInputs(): HTMLInputElement[] {
  return screen.getAllByLabelText("modal.export_folder.label");
}

/** The password field of the `.7z` option, or of the option named by `title`. */
function passwordInput(title = SEVEN_ZIP_TITLE): HTMLInputElement {
  return within(card(title)).getByLabelText(PASSWORD_LABEL);
}

/** The `.7z`'s new password, under A new password. */
function newPasswordInput(): HTMLInputElement {
  return within(card(ARCHIVE_OWN)).getByLabelText("vault.export.dialog.seven_zip_new_password");
}

/** Its confirmation. */
function confirmInput(): HTMLInputElement {
  return within(card(ARCHIVE_OWN)).getByLabelText(
    "vault.export.dialog.seven_zip_new_password_confirm",
  );
}

/** Open the More options of the option named by `title`. */
function openMore(title: string) {
  fireEvent.click(moreButton(title));
}

function moreButton(title: string): HTMLButtonElement {
  return within(card(title)).getByRole("button", { name: /^app\.menu\.more/ });
}

function includeSwitch(title: string, label: string): HTMLElement {
  return within(card(title)).getByLabelText(label);
}

function needsStep(title: string): boolean {
  return card(title).className.includes("vault-status-recovery");
}

function inactive(element: HTMLElement): boolean {
  return element.matches(":disabled");
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  // jsdom lays nothing out: without a box in the viewport, the Select popover
  // reads its trigger as scrolled away and closes.
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({ top: 100, left: 100, right: 200, bottom: 130, width: 100, height: 30 }) as DOMRect;
});

beforeEach(() => void services.backups.preview.mockResolvedValue([backupPreviewRow()]));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pickFolder.mockReset();
});

/** Opens the .zip's More options, and waits for what each choice of backups takes. */
async function openBackups() {
  openMore(ZIP_TITLE);
  await screen.findAllByText(/backup\.scope\.summary/);
}

describe("ExportVaultModal", () => {
  it("asks for the .zip folder before Export, and exports into it", async () => {
    const onConfirm = show();
    await waitFor(() =>
      expect(screen.getByText("vault.export.option.seven_zip_desc")).toBeDefined(),
    );
    expect(needsStep(ZIP_TITLE)).toBe(true);
    expect(exportButton().disabled).toBe(true);
    expect(pickFolder).not.toHaveBeenCalled();

    fireEvent.change(folderInputs()[0], { target: { value: " /media/usb " } });
    expect(needsStep(ZIP_TITLE)).toBe(false);
    act(() => exportButton().click());
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ format: "store_zip", password: undefined }),
      "/media/usb",
    );
  });

  it("takes the .zip's backups along only when its switch is on, off by default", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    await openBackups();
    const none = within(card(ZIP_TITLE)).getByDisplayValue("none") as HTMLInputElement;
    expect(none.checked).toBe(true);

    fireEvent.change(folderInputs()[0], { target: { value: "/media/usb" } });
    fireEvent.click(within(card(ZIP_TITLE)).getByText("backup.scope.active"));
    fireEvent.click(exportButton());
    expect(onConfirm).toHaveBeenLastCalledWith(
      expect.objectContaining({
        format: "store_zip",
        include: { workspace: true, settings: true, backups: "in_use" },
      }),
      "/media/usb",
    );
  });

  it("includes other folders only after opting in", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    await openBackups();
    fireEvent.change(folderInputs()[0], { target: { value: "/media/usb" } });
    fireEvent.click(screen.getByText("backup.scope.active"));
    fireEvent.click(screen.getByText("backup.scope.all"));
    fireEvent.click(exportButton());
    expect(onConfirm).toHaveBeenLastCalledWith(
      expect.objectContaining({
        format: "store_zip",
        include: { workspace: true, settings: true, backups: "all" },
      }),
      "/media/usb",
    );
  });

  it("offers the backups only on the .zip of the store", async () => {
    show();
    await capabilitiesLoaded();
    openMore(ZIP_TITLE);
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    openMore(SEVEN_ZIP_TITLE);
    expect(screen.getAllByText("backup.scope.active")).toHaveLength(1);
  });

  it("picks the .zip folder from its own Choose folder button", async () => {
    pickFolder.mockResolvedValue("/media/usb");
    show();
    const [zipChoose] = screen.getAllByRole("button", { name: "modal.export_folder.choose" });
    fireEvent.click(zipChoose);
    await waitFor(() => expect(folderInputs()[0].value).toBe("/media/usb"));
    expect(pickFolder).toHaveBeenCalledWith(null, "vault.export.dialog.picker_title.store_zip");
  });

  it("shows the .7z password and folder before it is chosen, inactive until then", async () => {
    show();
    await waitFor(() =>
      expect(screen.getByText("vault.export.option.seven_zip_desc")).toBeDefined(),
    );
    expect(inactive(passwordInput())).toBe(true);
    expect(inactive(folderInputs()[1])).toBe(true);
    expect(inactive(folderInputs()[0])).toBe(false);

    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    expect(inactive(passwordInput())).toBe(false);
    expect(inactive(folderInputs()[1])).toBe(false);
    expect(inactive(folderInputs()[0])).toBe(true);
  });

  it("encrypts the .7z with the vault's password by default, once that password and its folder are in", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.change(folderInputs()[0], { target: { value: "/media/zips" } });
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));

    expect(radio(ARCHIVE_SAME).checked).toBe(true);
    expect(card(ARCHIVE_SAME).textContent).toContain("modal.vault_settings.badge.default");
    expect(inactive(newPasswordInput())).toBe(true);
    const below = Boolean(
      radio(ARCHIVE_OWN).compareDocumentPosition(folderInputs()[1]) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(below).toBe(true);
    expect(needsStep(SEVEN_ZIP_TITLE)).toBe(true);

    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    // The .zip folder does not stand in for the .7z one.
    expect(exportButton().disabled).toBe(true);
    expect(needsStep(SEVEN_ZIP_TITLE)).toBe(true);

    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    expect(needsStep(SEVEN_ZIP_TITLE)).toBe(false);
    act(() => exportButton().click());
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "seven_zip",
        password: STRONG_PASSWORD,
        archivePassword: STRONG_PASSWORD,
      }),
      "/media/sevens",
    );
  });

  it("encrypts the .7z with a new password once it is typed and confirmed", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    expect(exportButton().disabled).toBe(false);

    fireEvent.click(screen.getByText(ARCHIVE_OWN));
    expect(radio(ARCHIVE_OWN).checked).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(newPasswordInput()));
    expect(needsStep(ARCHIVE_OWN)).toBe(true);
    expect(needsStep(SEVEN_ZIP_TITLE)).toBe(true);
    expect(exportButton().disabled).toBe(true);

    fireEvent.change(newPasswordInput(), { target: { value: "a lantern on the far shore" } });
    fireEvent.change(confirmInput(), { target: { value: "a lantern on the far" } });
    expect(within(card(ARCHIVE_OWN)).getByRole("alert").textContent).toBe(
      "vault.create.error.password_mismatch",
    );
    expect(exportButton().disabled).toBe(true);

    // The vault's password needs none of it: the dimmed fields say nothing.
    fireEvent.click(screen.getByText(ARCHIVE_SAME));
    expect(within(card(ARCHIVE_OWN)).queryByRole("alert")).toBeNull();
    expect(exportButton().disabled).toBe(false);
    fireEvent.click(screen.getByText(ARCHIVE_OWN));
    expect(exportButton().disabled).toBe(true);

    fireEvent.change(confirmInput(), { target: { value: "a lantern on the far shore" } });
    expect(within(card(ARCHIVE_OWN)).queryByRole("alert")).toBeNull();
    expect(needsStep(ARCHIVE_OWN)).toBe(false);
    expect(needsStep(SEVEN_ZIP_TITLE)).toBe(false);
    act(() => exportButton().click());
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "seven_zip",
        password: STRONG_PASSWORD,
        archivePassword: "a lantern on the far shore",
      }),
      "/media/sevens",
    );
  });

  it("marks the whole .7z option insecure while it has no password, and asks for none", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    openMore(SEVEN_ZIP_TITLE);
    // Only the choice itself wears the badge until it is chosen.
    expect(within(card(SEVEN_ZIP_TITLE)).getAllByText(INSECURE)).toHaveLength(1);
    const names = () => includeSwitch(SEVEN_ZIP_TITLE, ENCRYPT_NAMES) as HTMLInputElement;
    const namesOn = names().getAttribute("aria-checked") ?? String(names().checked);
    expect(inactive(names())).toBe(false);

    fireEvent.click(screen.getByText(ARCHIVE_NONE));
    expect(radio(ARCHIVE_NONE).checked).toBe(true);
    expect(card(ARCHIVE_NONE).textContent).toContain(
      "vault.export.dialog.seven_zip_archive_none_desc",
    );
    expect(within(card(SEVEN_ZIP_TITLE)).getAllByText(INSECURE)).toHaveLength(2);
    // The names stay visible in a file with no password; the choice keeps its value.
    expect(inactive(names())).toBe(true);
    expect(names().getAttribute("aria-checked") ?? String(names().checked)).toBe(namesOn);

    // The vault's own password is still needed, to read its files.
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    expect(exportButton().disabled).toBe(true);
    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    exportInsecure();
    expect(onConfirm).toHaveBeenCalledOnce();
    const [request, folder] = onConfirm.mock.calls[0];
    expect(folder).toBe("/media/sevens");
    expect(request).toMatchObject({
      format: "seven_zip",
      password: STRONG_PASSWORD,
      archiveUnencrypted: true,
    });
    expect(request.archivePassword).toBeUndefined();

    fireEvent.click(screen.getByText(ARCHIVE_SAME));
    expect(within(card(SEVEN_ZIP_TITLE)).getAllByText(INSECURE)).toHaveLength(1);
    expect(inactive(names())).toBe(false);
  });

  it("shows a running .7z with no password as insecure when the window opens again", async () => {
    show({
      running: {
        format: "seven_zip",
        archiveUnencrypted: true,
        startedAt: Date.now(),
        progress: null,
        stoppingSince: null,
      },
    });
    await capabilitiesLoaded();
    expect(within(card(SEVEN_ZIP_TITLE)).getByText(INSECURE)).toBeDefined();
  });

  it("says on Same as the vault's, not under the field, that the vault's password is weak", async () => {
    show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    const same = within(card(ARCHIVE_SAME));
    expect(same.queryByText(INSECURE)).toBeNull();

    fireEvent.change(passwordInput(), { target: { value: "password1" } });
    expect(same.getByText(INSECURE)).toBeDefined();
    expect(same.getByText("password_weakness.common")).toBeDefined();
    expect(screen.getAllByText("password_weakness.common")).toHaveLength(1);

    fireEvent.change(passwordInput(), { target: { value: "a lantern on the far shore " } });
    expect(same.queryByText(INSECURE)).toBeNull();
    // A space is no weakness: the field says it.
    expect(same.queryByText("password_space.both")).toBeNull();
    expect(screen.getByText("password_space.both")).toBeDefined();
  });

  it("judges a new .7z password against the vault's public text and its password", async () => {
    show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.click(screen.getByText(ARCHIVE_OWN));
    fireEvent.change(newPasswordInput(), { target: { value: "Notes2026" } });
    expect(within(card(ARCHIVE_OWN)).getByText("password_weakness.public")).toBeDefined();

    fireEvent.change(passwordInput(), { target: { value: "a lantern on the far shore" } });
    fireEvent.change(newPasswordInput(), { target: { value: "a lantern on the far shore" } });
    expect(within(card(ARCHIVE_OWN)).getByText("password_weakness.current")).toBeDefined();

    fireEvent.click(screen.getByText(ARCHIVE_SAME));
    expect(screen.queryByText("password_weakness.current")).toBeNull();
  });

  it("asks for a second press before an export with no encryption, on a button that says so", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(PLAIN_TITLE));
    fireEvent.change(passwordInput(PLAIN_TITLE), { target: { value: STRONG_PASSWORD } });
    fireEvent.change(folderInputs()[2], { target: { value: "/media/plain" } });
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);

    fireEvent.click(exportButton());
    expect(screen.getByText("vault.export.dialog.unencrypted_confirm")).toBeDefined();
    // The second half of a double click does not answer it.
    now.mockReturnValue(10_000 + ROW_ARM_CONFIRM_AFTER_MS - 1);
    fireEvent.click(confirmButton()!);
    expect(onConfirm).not.toHaveBeenCalled();

    // A press in the window, or a change to what would be exported, takes it back.
    fireEvent.pointerDown(card(ZIP_TITLE));
    expect(confirmButton()).toBeNull();
    fireEvent.click(exportButton());
    fireEvent.change(folderInputs()[2], { target: { value: "/media/other" } });
    expect(confirmButton()).toBeNull();
    expect(screen.queryByText("vault.export.dialog.unencrypted_confirm")).toBeNull();

    fireEvent.click(exportButton());
    now.mockReturnValue(10_000 + 2 * ROW_ARM_CONFIRM_AFTER_MS);
    fireEvent.click(confirmButton()!);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][1]).toBe("/media/other");
  });

  it("asks for a second press while the .7z takes a weak password, by Enter as well", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    fireEvent.change(passwordInput(), { target: { value: "password1" } });
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);

    fireEvent.keyDown(passwordInput(), { key: "Enter" });
    expect(confirmButton()).not.toBeNull();
    // On the option, and above the button.
    expect(screen.getAllByText("password_weakness.common")).toHaveLength(2);
    now.mockReturnValue(10_000 + ROW_ARM_CONFIRM_AFTER_MS);
    fireEvent.keyDown(passwordInput(), { key: "Enter", repeat: true });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.keyDown(passwordInput(), { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("exports the vault's .zip and a .7z with a good password on one press", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.change(folderInputs()[0], { target: { value: "/media/zips" } });
    fireEvent.click(exportButton());
    expect(onConfirm).toHaveBeenCalledOnce();

    // The vault's own password may be weak: the .7z takes another one.
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    fireEvent.change(passwordInput(), { target: { value: "password1" } });
    fireEvent.click(screen.getByText(ARCHIVE_OWN));
    fireEvent.change(newPasswordInput(), { target: { value: STRONG_PASSWORD } });
    fireEvent.change(confirmInput(), { target: { value: STRONG_PASSWORD } });
    fireEvent.click(exportButton());
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("goes from the vault password to the folder field on Enter, then exports", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.keyDown(passwordInput(), { key: "Enter" });
    expect(document.activeElement).not.toBe(folderInputs()[1]);

    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    fireEvent.keyDown(passwordInput(), { key: "Enter" });
    expect(document.activeElement).toBe(folderInputs()[1]);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });

    fireEvent.keyDown(passwordInput(), { key: "Enter" });
    expect(pickFolder).not.toHaveBeenCalled();
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "seven_zip",
        password: STRONG_PASSWORD,
        archivePassword: STRONG_PASSWORD,
      }),
      "/media/sevens",
    );
  });

  it("goes through a new password and its confirmation on Enter before the folder field", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.click(screen.getByText(ARCHIVE_OWN));
    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    fireEvent.keyDown(passwordInput(), { key: "Enter" });
    expect(document.activeElement).toBe(newPasswordInput());

    fireEvent.keyDown(newPasswordInput(), { key: "Enter" });
    expect(document.activeElement).toBe(newPasswordInput());
    fireEvent.change(newPasswordInput(), { target: { value: "a lantern on the far shore" } });
    fireEvent.keyDown(newPasswordInput(), { key: "Enter" });
    expect(document.activeElement).toBe(confirmInput());

    fireEvent.change(confirmInput(), { target: { value: "a lantern" } });
    fireEvent.keyDown(confirmInput(), { key: "Enter" });
    expect(document.activeElement).toBe(confirmInput());

    fireEvent.change(confirmInput(), { target: { value: "a lantern on the far shore" } });
    fireEvent.keyDown(confirmInput(), { key: "Enter" });
    expect(document.activeElement).toBe(folderInputs()[1]);
    expect(pickFolder).not.toHaveBeenCalled();
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });

    fireEvent.keyDown(confirmInput(), { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ archivePassword: "a lantern on the far shore" }),
      "/media/sevens",
    );
  });

  it("keeps its choices when the vault list re-renders it", async () => {
    const { rerender } = render(createElement(Harness, { onConfirm: vi.fn() }));
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });

    rerender(createElement(Harness, { onConfirm: vi.fn(), failure: REFUSED }));
    await capabilitiesLoaded();
    expect(radio(SEVEN_ZIP_TITLE).checked).toBe(true);
    expect(passwordInput().value).toBe(STRONG_PASSWORD);
  });

  it("gives the cursor to a refused password once its export ended", async () => {
    const { rerender } = render(createElement(Harness, { onConfirm: vi.fn() }));
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    folderInputs()[1].focus();

    const running = {
      format: "seven_zip" as const,
      startedAt: Date.now(),
      progress: null,
      stoppingSince: null,
    };
    rerender(createElement(Harness, { onConfirm: vi.fn(), running }));
    rerender(createElement(Harness, { onConfirm: vi.fn(), failure: REFUSED }));
    expect(document.activeElement).toBe(passwordInput());
  });

  it("marks a refused password on its field and waits until it is edited", async () => {
    const onClearFailure = vi.fn();
    const onConfirm = show({ failure: REFUSED, onClearFailure });
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    onClearFailure.mockClear();
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    expect(onClearFailure).not.toHaveBeenCalled();
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    expect(passwordInput().getAttribute("aria-invalid")).toBe("true");
    expect(within(card(SEVEN_ZIP_TITLE)).getByRole("alert").textContent).toBe(
      "error.wrong_password",
    );
    expect(needsStep(SEVEN_ZIP_TITLE)).toBe(true);
    expect(exportButton().disabled).toBe(true);
    fireEvent.keyDown(passwordInput(), { key: "Enter" });
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(passwordInput(), { target: { value: "another try" } });
    expect(onClearFailure).toHaveBeenCalled();
  });

  it("says why the export failed above its button, until something in it changes", async () => {
    const onClearFailure = vi.fn();
    const props = { onConfirm: vi.fn(), onClearFailure };
    const { rerender } = render(createElement(Harness, props));
    await capabilitiesLoaded();
    fireEvent.change(folderInputs()[0], { target: { value: "/media/usb" } });
    const failure = { passwordError: null, reason: "error.export_space_short" };
    rerender(createElement(Harness, { ...props, failure }));

    expect(screen.getByRole("alert").textContent).toBe("error.export_space_short");
    expect(folderInputs()[0].value).toBe("/media/usb");
    expect(exportButton().disabled).toBe(false);
    expect(onClearFailure).not.toHaveBeenCalled();

    fireEvent.change(folderInputs()[0], { target: { value: "/media/other" } });
    expect(onClearFailure).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText(PLAIN_TITLE));
    expect(onClearFailure.mock.calls.length).toBeGreaterThan(1);
  });

  it("locks the options and shows the running export inside its own option", async () => {
    show({
      running: {
        format: "seven_zip",
        startedAt: Date.now(),
        progress: { bytesDone: 512, bytesTotal: 2048, stoppable: true },
        stoppingSince: null,
      },
    });
    await capabilitiesLoaded();

    expect(radio(SEVEN_ZIP_TITLE).checked).toBe(true);
    expect(radio(ZIP_TITLE).disabled).toBe(true);
    const bar = within(card(SEVEN_ZIP_TITLE)).getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
    expect(within(card(SEVEN_ZIP_TITLE)).getByRole("status").textContent).toBe(
      "vault.export.dialog.progress",
    );
    expect(within(card(ZIP_TITLE)).queryByRole("progressbar")).toBeNull();
    // The running option shows its progress in place of its fields.
    expect(within(card(SEVEN_ZIP_TITLE)).queryByLabelText(PASSWORD_LABEL)).toBeNull();
    // The one footer button stops the export instead of starting one.
    expect(screen.queryByRole("button", { name: "vault.export.dialog.confirm" })).toBeNull();
    expect(screen.getByRole("button", { name: "vault.export.dialog.stop" })).toBeDefined();
  });

  it("offers the plain-text .zip last, in red, with its own password and folder", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();

    const formatGroup = radio(ZIP_TITLE).name;
    const radios = Array.from(
      document.querySelectorAll(`input[type="radio"][name="${formatGroup}"]`),
    );
    const formats = radios.map((input) => input.getAttribute("value"));
    expect(formats).toEqual(["store_zip", "seven_zip", "plain_zip"]);
    expect(card(PLAIN_TITLE).textContent).toContain("modal.vault_settings.badge.insecure");
    expect(card(PLAIN_TITLE).className).toContain("--danger-border");

    fireEvent.click(screen.getByText(PLAIN_TITLE));
    expect(radio(PLAIN_TITLE).checked).toBe(true);
    expect(card(PLAIN_TITLE).className).toContain("vault-status-recovery");
    expect(exportButton().disabled).toBe(true);

    fireEvent.change(passwordInput(PLAIN_TITLE), { target: { value: STRONG_PASSWORD } });
    expect(needsStep(PLAIN_TITLE)).toBe(true);
    fireEvent.change(folderInputs()[2], { target: { value: "/media/plain" } });
    expect(needsStep(PLAIN_TITLE)).toBe(false);
    expect(card(PLAIN_TITLE).className).toContain("--danger-border");
    expect(passwordInput().value).toBe("");

    exportInsecure();
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "plain_zip",
        password: STRONG_PASSWORD,
        include: { workspace: true, settings: true, backups: "none" },
      }),
      "/media/plain",
    );
  });

  it("keeps each option's toggles apart, on by default", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    const layout = "vault.export.dialog.include_workspace";
    const settings = "vault.export.dialog.include_settings";
    expect(within(card(ZIP_TITLE)).queryByLabelText(layout)).toBeNull();

    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    openMore(SEVEN_ZIP_TITLE);
    fireEvent.click(includeSwitch(SEVEN_ZIP_TITLE, layout));
    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    fireEvent.click(exportButton());
    expect(onConfirm).toHaveBeenLastCalledWith(
      expect.objectContaining({
        include: { workspace: false, settings: true, backups: "none" },
      }),
      "/media/sevens",
    );

    fireEvent.click(screen.getByText(PLAIN_TITLE));
    openMore(PLAIN_TITLE);
    fireEvent.click(includeSwitch(PLAIN_TITLE, settings));
    fireEvent.change(passwordInput(PLAIN_TITLE), { target: { value: STRONG_PASSWORD } });
    fireEvent.change(folderInputs()[2], { target: { value: "/media/plain" } });
    exportInsecure();
    expect(onConfirm).toHaveBeenLastCalledWith(
      expect.objectContaining({
        include: { workspace: true, settings: false, backups: "none" },
      }),
      "/media/plain",
    );
  });

  it("shows a refusal only on the option that got it and clears it on a new choice", async () => {
    const onClearFailure = vi.fn();
    show({ failure: REFUSED, onClearFailure });
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(PLAIN_TITLE));
    expect(onClearFailure).toHaveBeenCalled();
    expect(within(card(PLAIN_TITLE)).getByRole("alert").textContent).toBe("error.wrong_password");
    expect(within(card(SEVEN_ZIP_TITLE)).queryByRole("alert")).toBeNull();
  });

  it("stops a running export once, then waits for it to settle", async () => {
    const onStop = vi.fn();
    const running = {
      format: "store_zip" as const,
      startedAt: Date.now(),
      progress: null,
      stoppingSince: null,
    };
    const { rerender } = render(createElement(Harness, { onConfirm: vi.fn(), onStop, running }));
    await capabilitiesLoaded();

    pressStop(screen.getByRole("button", { name: "vault.export.dialog.stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    rerender(
      createElement(Harness, {
        onConfirm: vi.fn(),
        onStop,
        running: { ...running, stoppingSince: Date.now() },
      }),
    );
    const stopping = screen.getByRole("button", { name: "vault.export.dialog.stopping" });
    expect((stopping as HTMLButtonElement).disabled).toBe(true);
  });

  it("ignores a press on Stop right after it took Export's place", async () => {
    const onStop = vi.fn();
    show({
      onStop,
      running: { format: "store_zip", startedAt: null, progress: null, stoppingSince: null },
    });
    await capabilitiesLoaded();

    fireEvent.click(screen.getByRole("button", { name: "vault.export.dialog.stop" }));
    expect(onStop).not.toHaveBeenCalled();
  });

  it("shows a running .zip export in the .zip option", async () => {
    show({
      running: {
        format: "store_zip",
        startedAt: Date.now(),
        progress: null,
        stoppingSince: null,
      },
    });
    await capabilitiesLoaded();

    expect(radio(ZIP_TITLE).checked).toBe(true);
    expect(radio(SEVEN_ZIP_TITLE).disabled).toBe(true);
    expect(within(card(ZIP_TITLE)).getByRole("status").textContent).toBe(
      "vault.export.dialog.measuring",
    );
    expect(within(card(SEVEN_ZIP_TITLE)).queryByRole("progressbar")).toBeNull();
  });

  it("picks the .7z compression level from a select and sends it on Export", async () => {
    const onConfirm = show();
    await capabilitiesLoaded();
    const sevenZipCard = card(SEVEN_ZIP_TITLE);
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    openMore(SEVEN_ZIP_TITLE);
    fireEvent.click(screen.getByText(ZIP_TITLE));
    const select = within(sevenZipCard).getByRole("combobox", {
      name: "modal.vault_settings.field.seven_zip.compression",
    });
    expect(inactive(select)).toBe(true);

    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    expect(inactive(select)).toBe(false);
    expect(select.textContent).toContain("modal.vault_settings.option.seven_zip.compression.none");
    expect(
      within(sevenZipCard).getByText("modal.vault_settings.option.seven_zip.compression.none_desc"),
    ).toBeDefined();

    fireEvent.click(select);
    fireEvent.click(
      screen.getByRole("option", {
        name: "modal.vault_settings.option.seven_zip.compression.high",
      }),
    );
    expect(select.textContent).toContain("modal.vault_settings.option.seven_zip.compression.high");
    expect(
      within(sevenZipCard).getByText("modal.vault_settings.option.seven_zip.compression.high_desc"),
    ).toBeDefined();

    fireEvent.change(passwordInput(), { target: { value: STRONG_PASSWORD } });
    fireEvent.change(folderInputs()[1], { target: { value: "/media/sevens" } });
    fireEvent.click(exportButton());
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "seven_zip",
        sevenZip: expect.objectContaining({ compression: "high" }),
      }),
      "/media/sevens",
    );
  });

  it("keeps what each option can leave as it is in a closed More options", async () => {
    show();
    await capabilitiesLoaded();
    for (const title of [ZIP_TITLE, SEVEN_ZIP_TITLE, PLAIN_TITLE]) {
      fireEvent.click(screen.getByText(title));
      expect(moreButton(title).getAttribute("aria-expanded")).toBe("false");
    }
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps No password in More options, in sight while it is chosen", async () => {
    show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    expect(screen.queryByText(ARCHIVE_NONE)).toBeNull();
    openMore(SEVEN_ZIP_TITLE);
    // One choice of three, though it sits apart.
    expect(radio(ARCHIVE_NONE).name).toBe(radio(ARCHIVE_SAME).name);
    fireEvent.click(screen.getByText(ARCHIVE_NONE));
    expect(radio(ARCHIVE_SAME).checked).toBe(false);

    openMore(SEVEN_ZIP_TITLE);
    expect(moreButton(SEVEN_ZIP_TITLE).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByText(ARCHIVE_SAME));
    expect(radio(ARCHIVE_SAME).checked).toBe(true);
    expect(moreButton(SEVEN_ZIP_TITLE).getAttribute("aria-expanded")).toBe("false");
  });

  it("shows on the closed More options which backups the .zip takes", async () => {
    show();
    await capabilitiesLoaded();
    expect(moreButton(ZIP_TITLE).textContent).toContain("backup.scope.none");
    await openBackups();
    fireEvent.click(within(card(ZIP_TITLE)).getByText("backup.scope.all"));
    openMore(ZIP_TITLE);
    expect(moreButton(ZIP_TITLE).getAttribute("aria-expanded")).toBe("false");
    expect(moreButton(ZIP_TITLE).textContent).toContain("backup.scope.all");
  });

  it("holds More options open while the chosen backups cannot be exported", async () => {
    services.backups.preview.mockRejectedValue(new Error("away"));
    show();
    await capabilitiesLoaded();
    fireEvent.change(folderInputs()[0], { target: { value: "/media/usb" } });
    openMore(ZIP_TITLE);
    fireEvent.click(within(card("backup.scope.all")).getByText("backup.scope.all"));
    await waitFor(() => expect(exportButton().disabled).toBe(true));
    openMore(ZIP_TITLE);
    expect(moreButton(ZIP_TITLE).getAttribute("aria-expanded")).toBe("true");
    expect(within(card(ZIP_TITLE)).getAllByText("action.retry")).toHaveLength(2);
  });

  it("says in the .7z card when the vault's settings leave file names readable", async () => {
    const summary = "vault.export.dialog.names_readable";
    vi.spyOn(services.vault, "getSettings").mockResolvedValueOnce({
      seven_zip: { encrypt_file_names: false, compression: "none" },
    } as never);
    show();
    await capabilitiesLoaded();
    await waitFor(() => expect(within(card(SEVEN_ZIP_TITLE)).getByText(summary)).toBeDefined());
  });

  it("refuses a relative folder", () => {
    show();
    fireEvent.change(folderInputs()[0], { target: { value: "Downloads" } });
    expect(screen.getByText("modal.export_folder.not_absolute")).toBeDefined();
    expect(exportButton().disabled).toBe(true);
  });

  it("generates a hidden 20-character password for a new .7z password without filling confirmation", async () => {
    services.vaultSecurity.generatePassword.mockClear();
    show();
    await capabilitiesLoaded();
    fireEvent.click(screen.getByText(SEVEN_ZIP_TITLE));
    fireEvent.click(screen.getByText(ARCHIVE_OWN));
    fireEvent.click(screen.getByRole("button", { name: "action.generate_password_label" }));
    await waitFor(() => expect(services.vaultSecurity.generatePassword).toHaveBeenCalledWith(20));
    await waitFor(() => expect(newPasswordInput().value).toBe("Ab3!Cd4@Ef5#Gh6$Jk7%"));
    expect(newPasswordInput().type).toBe("password");
    expect(
      (
        screen.getByLabelText(
          "vault.export.dialog.seven_zip_new_password_confirm",
        ) as HTMLInputElement
      ).value,
    ).toBe("");
  });
});
