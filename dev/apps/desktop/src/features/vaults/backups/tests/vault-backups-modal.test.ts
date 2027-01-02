/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BackupFolder,
  BackupFolderListing,
  BackupFolderReader,
  DeleteMode,
  VaultBackupDeleting,
  VaultBackupEntry,
  VaultListItem,
} from "@upriv/shared";
import type {
  BackupExportJob,
  BackupMoveJob,
  DeleteQueueView,
  PasswordChangeBackupStep,
  VaultCloseBackupWork,
  VaultBackupJob,
} from "@upriv/shared/react";
import { useExportFolder } from "@/hooks/useExportFolder";
import {
  backupEntry,
  backupFolderCalls,
  defaultFolder,
  heldFolder,
  type HeldFolder,
} from "@/lib/tests/backupStubs";
import { pressMoreOptions } from "@/lib/tests/pressMoreOptions";
import { pressStop } from "@/lib/tests/pressStop";
import { VaultBackupsModal } from "../VaultBackupsModal";

const pickFolder = vi.fn<(initial: string | null, title: string) => Promise<string | null>>();

const PIN = backupEntry("20260102000000", { pinned: true, sizeBytes: 2048 });
const PLAIN = backupEntry("20260101000000", { sizeBytes: 1024 });
const PIN_KEY = PIN.key;
const PLAIN_KEY = PLAIN.key;

/** The folder `f2` of this device's lists, on a drive, holding `entries`. */
function driveFolder(
  entries: VaultBackupEntry[],
  listing: Partial<BackupFolderListing> = {},
  folder: Partial<BackupFolder> = {},
): HeldFolder {
  return heldFolder(
    {
      folder: "f2",
      path: "/mnt/drive/upriv-backups/notes",
      name: "Travel drive",
      device: { id: "b".repeat(32), system: "linux" },
      ...folder,
    },
    entries,
    listing,
  );
}

/** A backup in the folder `f2` on a drive. */
const ON_DRIVE = backupEntry("20260103000000", {
  key: "f2/rotating/20260103000000-notes.zip",
  sizeBytes: 4096,
  path: "/mnt/drive/upriv-backups/notes/rotating/20260103000000-notes.zip",
});

// The same service objects on every render, as the app's context gives them.
const services = vi.hoisted(() => ({
  dataFolder: {} as { pickFolder?: unknown },
  backups: {
    renameBackup: async (..._args: unknown[]): Promise<unknown> => null,
    forgetFolder: async (..._args: unknown[]): Promise<void> => undefined,
  },
  toast: {
    toast: null,
    dismiss: () => {},
    show: () => {},
    showError: () => {},
    errorText: (_error: unknown, fallback: string) => fallback,
  },
}));
services.dataFolder.pickFolder = pickFolder;

/** What core answers of these folders from now on. The next backup goes to `inUse`. */
function holds(
  held: HeldFolder[],
  inUse: Parameters<typeof backupFolderCalls>[1] = { folder: "data" },
  order = ["f2", "data"],
) {
  Object.assign(services.backups, backupFolderCalls(held, inUse, order));
}

/** The default folder in use, and a folder of the lists that holds nothing yet. */
function holdsInData(...entries: VaultBackupEntry[]) {
  holds([defaultFolder(entries), driveFolder([], {}, { recorded: false })]);
}

const IN_DRIVE = { folder: "f2" };

/** Every translation asked for with params, so a test can read what a sentence names. */
const listParams = vi.hoisted(() => [] as { key: string; params: Record<string, string> }[]);

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => {
      if (params) listParams.push({ key, params });
      return key;
    },
    dateFormat: { locale: "en", timeFormat: "24h", dateOrder: "day" },
  }),
}));
vi.mock("@/hooks/useErrorToast", () => ({ useErrorToast: () => services.toast }));
vi.mock("@/platform/services", () => ({
  useBackupService: () => services.backups,
  useDataFolderService: () => services.dataFolder,
}));

const vault: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
};

const EMPTY_QUEUE: DeleteQueueView = { running: null, waiting: [], deleteNowOffered: false };

interface HarnessProps {
  backupJob?: VaultBackupJob | null;
  onStopBackup?: () => void;
  vaultRow?: VaultListItem;
  closeBackup?: (VaultCloseBackupWork & { stoppingSince: number | null }) | null;
  onStopCloseBackup?: () => void;
  changeBackup?: PasswordChangeBackupStep | null;
  onStopChangeBackup?: () => void;
  onCreateVaultFromBackup?: (backup: VaultBackupEntry) => void;
  canBackUpNow?: boolean;
  listRefreshToken?: number;
  exportJob?: BackupExportJob | null;
  onExport: (keys: readonly string[], destDir: string) => void;
  onExportBusy?: () => void;
  onStopExport?: () => void;
  moveJob?: BackupMoveJob | null;
  onMove?: (keys: readonly string[], folder: string) => void;
  onStopMove?: () => void;
  onClose?: () => void;
  deleteAllowed?: boolean;
  deleteQueue?: DeleteQueueView;
  onDelete?: (keys: readonly string[], mode: DeleteMode, now: boolean) => boolean;
  onCancelDelete?: (id: string) => void;
  onDeleteNow?: () => void;
}

/** The window with the folder the vault list keeps. */
function Harness({
  vaultRow = vault,
  backupJob = null,
  onStopBackup = () => {},
  closeBackup = null,
  onStopCloseBackup = () => {},
  changeBackup = null,
  onStopChangeBackup = () => {},
  onCreateVaultFromBackup,
  canBackUpNow = true,
  listRefreshToken = 0,
  exportJob = null,
  onExport,
  onExportBusy = () => {},
  onStopExport = () => {},
  moveJob = null,
  onMove = () => {},
  onStopMove = () => {},
  onClose = () => {},
  deleteAllowed = true,
  deleteQueue = EMPTY_QUEUE,
  onDelete = () => true,
  onCancelDelete = () => {},
  onDeleteNow = () => {},
}: HarnessProps) {
  const exportFolder = useExportFolder("modal.backup.export_picker_title");
  return createElement(VaultBackupsModal, {
    vault: vaultRow,
    open: true,
    canBackUpNow,
    backupJob,
    closeBackup,
    onBackUpNow: () => {},
    onStopBackup,
    onStopCloseBackup,
    changeBackup,
    onStopChangeBackup,
    listRefreshToken,
    onClose,
    onCreateVaultFromBackup,
    exportFolder,
    exportJob,
    onExport,
    onExportBusy,
    onStopExport,
    moveJob,
    onMove,
    onStopMove,
    deleteAllowed,
    deleteQueue,
    onDelete,
    onCancelDelete,
    onDeleteNow,
  });
}

async function show(props: Omit<HarnessProps, "onExport"> = {}) {
  const onExport = vi.fn<(keys: readonly string[], destDir: string) => void>();
  render(createElement(Harness, { onExport, ...props }));
  await screen.findByText(PLAIN.fileName);
  return onExport;
}

function row(entry: VaultBackupEntry): HTMLElement {
  // An open ⋯ menu repeats the name in its heading, outside any row.
  const item = screen
    .getAllByText(entry.fileName)
    .map((node) => node.closest("li"))
    .find((node) => node !== null);
  if (!item) throw new Error(`no row for ${entry.stamp}`);
  return item;
}

function rowButton(entry: VaultBackupEntry, name: string): HTMLButtonElement {
  return within(row(entry)).getByRole("button", { name });
}

/** Opens the ⋯ menu of a backup's row, More options too, and returns that menu. */
function rowMenu(entry: VaultBackupEntry): HTMLElement {
  const trigger = within(row(entry)).getByRole("button", { name: "action.row_options" });
  fireEvent.click(trigger);
  const menu = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  if (!menu) throw new Error(`no menu for ${entry.stamp}`);
  pressMoreOptions(menu);
  return menu;
}

/**
 * The item labelled `name` of a backup's ⋯ menu, opened. By text: the
 * popover stays hidden until a real layout positions it.
 */
function rowAction(entry: VaultBackupEntry, name: string): HTMLButtonElement {
  const item = within(rowMenu(entry)).getByText(name).closest("button");
  if (!(item instanceof HTMLButtonElement)) throw new Error(`no item ${name}`);
  return item;
}

function job(keys: readonly string[], overrides: Partial<BackupExportJob> = {}): BackupExportJob {
  return {
    id: "job-1",
    vaultId: "notes",
    keys,
    startedAt: Date.now(),
    progress: { bytesDone: 512, bytesTotal: 1024, stoppable: true },
    stoppingSince: null,
    ...overrides,
  };
}

/** Each section's select-all box, in page order. */
function sectionBoxes(): HTMLInputElement[] {
  return screen.getAllByLabelText<HTMLInputElement>("modal.backup.select_section");
}

function rowBox(entry: VaultBackupEntry): HTMLInputElement {
  const box = row(entry).querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!box) throw new Error(`no checkbox for ${entry.stamp}`);
  return box;
}

/** A delete of backups of this vault, as the queue holds it. */
function backupDelete(keys: readonly string[]) {
  return {
    kind: "backups" as const,
    vaultId: "notes",
    displayName: "Notes",
    keys,
    mode: "keys" as DeleteMode,
    now: false,
  };
}

/** That delete, run by core. */
function runningBackupDelete(
  keys: readonly string[],
  patch: Partial<NonNullable<DeleteQueueView["running"]>> = {},
): NonNullable<DeleteQueueView["running"]> {
  return {
    ...backupDelete(keys),
    id: "run-1",
    startedAt: Date.now(),
    progress: { bytesDone: 1, bytesTotal: 4, stoppable: true, step: "overwriting_keys" },
    stoppingSince: null,
    ...patch,
  } as NonNullable<DeleteQueueView["running"]>;
}

/** A zip whose delete started in `all` mode and did not finish. */
const LEFT: VaultBackupDeleting = {
  key: "data/rotating/20251231000000-notes.zip",
  fileName: "20251231000000-notes.zip",
  name: "",
  pinned: false,
  sizeBytes: 64,
  mode: "all",
};

/** `second` comes after `first` in the page. */
function follows(first: Element, second: Element): boolean {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

beforeEach(() => holdsInData(PIN, PLAIN));

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  pickFolder.mockReset();
});

describe("Move backups", () => {
  it("moves a single backup from the panel under its row", async () => {
    const onMove = vi.fn();
    await show({ onMove });
    fireEvent.click(rowAction(PLAIN, "modal.backup.move"));
    await within(row(PLAIN)).findByText("Travel drive");
    fireEvent.click(rowButton(PLAIN, "modal.backup.move"));
    expect(onMove).toHaveBeenCalledWith([PLAIN_KEY], "f2");
    expect(screen.queryByText("modal.backup.move_to")).toBeNull();
  });

  it("shows the running move under its row, with Stop, when the window opens again", async () => {
    const onStopMove = vi.fn();
    const onClose = vi.fn();
    await show({
      moveJob: job([PLAIN_KEY]),
      onStopMove,
      onClose,
      onCreateVaultFromBackup: () => {},
    });
    const bar = within(row(PLAIN)).getByRole("progressbar", { name: "modal.backup.move" });
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(within(row(PLAIN)).getByText("modal.backup.move_background_note")).toBeTruthy();
    pressStop(rowButton(PLAIN, "action.stop"));
    expect(onStopMove).toHaveBeenCalledOnce();
    // Nothing else touches it, and the window closes over the move.
    const menu = within(rowMenu(PLAIN));
    for (const name of ["action.create_vault_from_backup", "modal.backup.export", "action.delete"])
      expect(menu.getByText(name).closest("button")?.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "action.close" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows a running move of several in the footer, and of another vault nowhere", async () => {
    await show({ moveJob: job([PIN_KEY, PLAIN_KEY]) });
    expect(screen.getByText("modal.backup.move_count").closest("li")).toBeNull();
    fireEvent.click(rowBox(PLAIN));
    const exportSelected = screen.getByRole<HTMLButtonElement>("button", {
      name: "modal.backup.export_selected",
    });
    expect(exportSelected.disabled).toBe(true);
    cleanup();
    await show({ moveJob: job([PLAIN_KEY], { vaultId: "other" }) });
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("names each folder as the lists do, and shows where the chosen one is", async () => {
    const onMove = vi.fn();
    holds([driveFolder([ON_DRIVE]), defaultFolder([PLAIN])], IN_DRIVE);
    await show({ onMove });
    for (const entry of [PLAIN, ON_DRIVE]) fireEvent.click(rowBox(entry));
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.move_selected" }));
    const select = await screen.findByRole("combobox");
    expect(select.textContent).toBe("Travel drive");
    const [drive, inData] = [driveFolder([]), defaultFolder([])].map(({ folder }) => folder.path);
    // Under the select; the folder's own section names it too.
    const chosenPath = () => select.parentElement?.parentElement?.querySelector("bdi")?.textContent;
    expect(chosenPath()).toBe(drive);

    fireEvent.click(select);
    const options = document.querySelector<HTMLElement>("[role=listbox]")!;
    fireEvent.click(within(options).getByText("folder_list.choice.default"));
    expect(select.textContent).toBe("folder_list.choice.default");
    expect(chosenPath()).toBe(inData);
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.move" }));
    expect(onMove).toHaveBeenCalledWith([ON_DRIVE.key], "data");
  });

  it("moves both tiers and skips items already at the destination", async () => {
    const onMove = vi.fn();
    holds([driveFolder([ON_DRIVE]), defaultFolder([PIN, PLAIN])], IN_DRIVE);
    await show({ onMove });
    for (const entry of [PIN, PLAIN, ON_DRIVE]) fireEvent.click(rowBox(entry));
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.move_selected" }));
    await screen.findByText("modal.backup.move_to");
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.move" }));
    expect(onMove).toHaveBeenCalledWith([PIN_KEY, PLAIN_KEY], "f2");
  });

  /** Move of what is selected, in the bar under the list. */
  const moveSelected = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "modal.backup.move_selected" });

  it("is disabled, in the row's menu and for what is selected, with no other folder set up", async () => {
    holds([defaultFolder([PIN, PLAIN])], { folder: "data" }, ["data"]);
    await show();
    fireEvent.click(rowBox(PLAIN));
    expect(moveSelected().disabled).toBe(true);
    expect(rowAction(PLAIN, "modal.backup.move").disabled).toBe(true);
    expect(screen.queryByText("modal.backup.move_to")).toBeNull();
  });

  it("is disabled for what is selected while an export reads one of them, a pinned one included", async () => {
    await show({ exportJob: job([PIN_KEY]) });
    fireEvent.click(rowBox(PLAIN));
    expect(moveSelected().disabled).toBe(false);
    fireEvent.click(rowBox(PIN));
    expect(moveSelected().disabled).toBe(true);
  });

  it("closes its panel when the backup leaves the list", async () => {
    const other = backupEntry("20260100000000");
    holdsInData(PIN, PLAIN, other);
    const onExport = vi.fn();
    const { rerender } = render(createElement(Harness, { onExport }));
    await screen.findByText(PLAIN.fileName);
    fireEvent.click(rowAction(PLAIN, "modal.backup.move"));
    await screen.findByText("modal.backup.move_to");
    // It is about one row: what is selected can still change.
    expect(rowBox(PIN).disabled).toBe(false);

    holdsInData(PIN, other);
    rerender(createElement(Harness, { onExport, listRefreshToken: 1 }));
    await waitFor(() => expect(screen.queryByText("modal.backup.move_to")).toBeNull());
  });
});

describe("VaultBackupsModal export", () => {
  it("grows the row with the folder step and opens no picker, so a path can be typed", async () => {
    const onExport = await show();

    fireEvent.click(rowAction(PLAIN, "modal.backup.export"));
    const field = await within(row(PLAIN)).findByLabelText("modal.export_folder.label");
    expect(document.activeElement).toBe(field);
    expect(rowAction(PLAIN, "modal.backup.export").getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.change(field, { target: { value: "/media/typed" } });
    fireEvent.click(rowButton(PLAIN, "modal.backup.export_confirm"));
    expect(onExport).toHaveBeenCalledWith([PLAIN_KEY], "/media/typed");
    expect(pickFolder).not.toHaveBeenCalled();
  });

  it("fills the field from Choose folder and waits for Export, then keeps the folder", async () => {
    pickFolder.mockResolvedValueOnce("/media/usb");
    const onExport = await show();

    fireEvent.click(rowAction(PLAIN, "modal.backup.export"));
    const field = await within(row(PLAIN)).findByLabelText("modal.export_folder.label");
    fireEvent.click(rowButton(PLAIN, "modal.export_folder.choose"));
    await waitFor(() => expect((field as HTMLInputElement).value).toBe("/media/usb"));
    expect(pickFolder).toHaveBeenCalledWith(null, "modal.backup.export_picker_title");
    expect(onExport).not.toHaveBeenCalled();
    fireEvent.click(rowButton(PLAIN, "modal.backup.export_confirm"));
    expect(onExport).toHaveBeenCalledWith([PLAIN_KEY], "/media/usb");

    fireEvent.click(rowAction(PIN, "modal.backup.export"));
    const kept = await within(row(PIN)).findByLabelText("modal.export_folder.label");
    expect((kept as HTMLInputElement).value).toBe("/media/usb");
    expect(onExport).toHaveBeenCalledOnce();
  });

  it("puts the step for several under the list, above the selection bar", async () => {
    const onExport = await show();

    for (const box of sectionBoxes()) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.export_selected" }));

    const title = await screen.findByText("modal.backup.export_count");
    expect(follows(row(PLAIN), title)).toBe(true);
    expect(follows(title, screen.getByText("modal.backup.selected_count"))).toBe(true);
    expect(within(row(PIN)).queryByLabelText("modal.export_folder.label")).toBeNull();

    fireEvent.change(screen.getByLabelText("modal.export_folder.label"), {
      target: { value: "/media/typed" },
    });
    fireEvent.submit(screen.getByLabelText("modal.export_folder.label"));
    expect(onExport).toHaveBeenCalledWith([PIN_KEY, PLAIN_KEY], "/media/typed");
  });

  it("shows the bar of one backup in its row, and locks only that row", async () => {
    const onStopExport = vi.fn();
    await show({ exportJob: job([PLAIN_KEY]), onStopExport });

    expect(within(row(PLAIN)).getByRole("progressbar")).toBeDefined();
    expect(within(row(PIN)).queryByRole("progressbar")).toBeNull();
    const exporting = within(rowMenu(PLAIN));
    for (const name of ["modal.backup.export", "action.delete"]) {
      expect(exporting.getByText(name).closest("button")?.disabled).toBe(true);
    }
    expect(rowAction(PIN, "action.delete").disabled).toBe(false);

    pressStop(rowButton(PLAIN, "modal.backup.export_stop"));
    expect(onStopExport).toHaveBeenCalledOnce();
  });

  it("shows the bar of several under the list", async () => {
    await show({ exportJob: job([PIN_KEY, PLAIN_KEY]) });

    const bar = screen.getByRole("progressbar");
    expect(follows(row(PLAIN), bar)).toBe(true);
    expect(within(row(PIN)).queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("button", { name: "modal.backup.export_stop" })).toBeDefined();
  });

  it("keeps Stop usable while a delete is being confirmed", async () => {
    const onStopExport = vi.fn();
    await show({ exportJob: job([PLAIN_KEY]), onStopExport });

    fireEvent.click(rowAction(PIN, "action.delete"));
    pressStop(rowButton(PLAIN, "modal.backup.export_stop"));
    expect(onStopExport).toHaveBeenCalledOnce();
  });

  it("shows nothing for an export of another vault, and reports it as busy", async () => {
    const onExportBusy = vi.fn();
    await show({ exportJob: job([PLAIN_KEY], { vaultId: "other" }), onExportBusy });

    expect(screen.queryByRole("progressbar")).toBeNull();
    const exportItem = rowAction(PLAIN, "modal.backup.export");
    act(() => {
      fireEvent.click(exportItem);
    });
    expect(onExportBusy).toHaveBeenCalledOnce();
    expect(pickFolder).not.toHaveBeenCalled();
  });

  it("says when the stop is on its way", async () => {
    await show({ exportJob: job([PLAIN_KEY], { stoppingSince: Date.now() }) });

    expect(rowButton(PLAIN, "modal.backup.export_stopping").disabled).toBe(true);
  });

  it("cannot stop while the file is being put in place", async () => {
    await show({
      exportJob: job([PLAIN_KEY], {
        progress: { bytesDone: 1024, bytesTotal: 1024, stoppable: false },
      }),
    });

    expect(rowButton(PLAIN, "modal.backup.export_stop").disabled).toBe(true);
  });

  it("bases the export hint on keys.length and falls back to the vault id when the backup's folder id is not a slug", async () => {
    const invalidId = backupEntry("20260101000000", { vaultId: "My Notes" });
    holdsInData(PIN, invalidId);
    listParams.length = 0;
    const onExport = vi.fn<(keys: readonly string[], destDir: string) => void>();
    const { rerender } = render(createElement(Harness, { onExport }));
    await screen.findByText(invalidId.fileName);

    fireEvent.click(rowAction(invalidId, "modal.backup.export"));
    await within(row(invalidId)).findByLabelText("modal.export_folder.label");
    expect(listParams).toContainEqual({
      key: "vault.export.dialog.folder_hint",
      params: {
        filename: "20260101000000-notes-backup.zip",
        numbered: "20260101000000-notes-backup_2.zip",
      },
    });
    fireEvent.click(rowButton(invalidId, "action.cancel"));

    // Selecting two backups stays a bundle hint even if one row disappears on refresh.
    for (const box of sectionBoxes()) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.export_selected" }));
    await screen.findByText("modal.backup.export_count");

    holdsInData(invalidId);
    listParams.length = 0;
    rerender(createElement(Harness, { onExport, listRefreshToken: 1 }));
    await waitFor(() => expect(screen.queryByText(PIN.fileName)).toBeNull());
    const hints = listParams.filter((entry) => entry.key === "vault.export.dialog.folder_hint");
    expect(hints.at(-1)).toEqual({
      key: "vault.export.dialog.folder_hint",
      params: {
        filename: "notes-backups.zip",
        numbered: "notes-backups_2.zip",
      },
    });
  });
});

describe("VaultBackupsModal close backup", () => {
  const closeBackup = (stoppingSince: number | null, stoppable = true) => ({
    vaultId: vault.id,
    startedAt: Date.now(),
    progress: { bytesDone: 10, bytesTotal: 40, stoppable, step: null },
    stoppingSince,
  });

  it("offers Cancel instead of Stop for a waiting manual backup", async () => {
    const cancel = vi.fn();
    await show({
      backupJob: {
        vaultId: "notes",
        id: "q",
        queued: true,
        progress: null,
        startedAt: null,
        stoppingSince: null,
      },
      onStopBackup: cancel,
    });
    expect(screen.getByText("modal.backup.queued_note")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "action.stop" })).toBeNull();
    pressStop(screen.getByRole("button", { name: "action.cancel" }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("shows the bar of the backup a close writes, with Stop in place of Back up now", async () => {
    const onStopCloseBackup = vi.fn();
    await show({ closeBackup: closeBackup(null), onStopCloseBackup });
    expect(screen.getByRole("progressbar", { name: "modal.backup.lock_backup" })).toBeDefined();
    expect(screen.getByText("modal.backup.lock_backup_hint")).toBeDefined();
    expect(screen.queryByRole("button", { name: "modal.backup.backup_now" })).toBeNull();

    pressStop(screen.getByRole("button", { name: "action.stop" }));
    expect(onStopCloseBackup).toHaveBeenCalledOnce();
  });

  it("says when the stop is on its way, and hides the bar meanwhile", async () => {
    await show({ closeBackup: closeBackup(Date.now()) });
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "vault.status.stopping" }).disabled,
    ).toBe(true);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("cannot stop while the zip is being put in place", async () => {
    await show({ closeBackup: closeBackup(null, false) });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "action.stop" }).disabled).toBe(
      true,
    );
  });
});

describe("VaultBackupsModal password change backup", () => {
  const changeBackup = (stoppingSince: number | null): PasswordChangeBackupStep => ({
    vaultId: vault.id,
    startedAt: Date.now(),
    progress: { bytesDone: 10, bytesTotal: 40, stoppable: true, step: "backing_up" },
    stoppingSince,
  });

  it("shows the bar of Back up first, whose Stop ends only that backup", async () => {
    const onStopChangeBackup = vi.fn();
    await show({ changeBackup: changeBackup(null), onStopChangeBackup });
    expect(screen.getByRole("progressbar", { name: "modal.backup.change_backup" })).toBeDefined();
    expect(screen.getByText("modal.backup.change_backup_hint")).toBeDefined();
    expect(screen.queryByRole("button", { name: "modal.backup.backup_now" })).toBeNull();

    pressStop(screen.getByRole("button", { name: "action.stop" }));
    expect(onStopChangeBackup).toHaveBeenCalledOnce();
  });

  it("says when that stop is on its way", async () => {
    await show({ changeBackup: changeBackup(Date.now()) });
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "vault.status.stopping" }).disabled,
    ).toBe(true);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});

describe("VaultBackupsModal sections", () => {
  it("shows no selection bar until a backup is chosen", async () => {
    await show();
    expect(screen.queryByText("modal.backup.selected_count")).toBeNull();

    fireEvent.click(rowBox(PIN));
    expect(screen.getByText("modal.backup.selected_count")).toBeDefined();
  });

  it("selects and clears only its own folder, its pins included", async () => {
    holds([driveFolder([ON_DRIVE]), defaultFolder([PIN, PLAIN])], IN_DRIVE);
    await show();
    const [inUse, dataFolder] = sectionBoxes();

    fireEvent.click(dataFolder);
    expect(rowBox(PIN).checked).toBe(true);
    expect(rowBox(PLAIN).checked).toBe(true);
    expect(rowBox(ON_DRIVE).checked).toBe(false);
    expect(inUse.checked).toBe(false);

    fireEvent.click(inUse);
    expect(rowBox(ON_DRIVE).checked).toBe(true);

    fireEvent.click(dataFolder);
    expect(rowBox(PIN).checked).toBe(false);
    expect(rowBox(PLAIN).checked).toBe(false);
    expect(rowBox(ON_DRIVE).checked).toBe(true);
  });

  it("lists a folder's pins before its other backups, under their own heading", async () => {
    await show();
    const pinned = screen.getByText("modal.backup.section.pinned");
    const rotating = screen.getByText("modal.backup.section.rotating");
    expect(follows(pinned, row(PIN))).toBe(true);
    expect(follows(row(PIN), rotating)).toBe(true);
    expect(follows(rotating, row(PLAIN))).toBe(true);
  });

  it("shows a folder partly chosen, and takes the rest on its box", async () => {
    holdsInData(PIN, PLAIN, backupEntry("20260100000000"));
    await show();
    const [box] = sectionBoxes();
    fireEvent.click(rowBox(PLAIN));
    expect(box.indeterminate).toBe(true);

    fireEvent.click(box);
    expect(box.checked).toBe(true);
    expect(box.indeterminate).toBe(false);
  });

  it("collapses from its header, and its box never toggles it", async () => {
    await show();
    const header = screen.getByRole("button", {
      name: "folder_list.choice.default folder_list.badge.in_use",
    });
    expect(header.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(sectionBoxes()[0]);
    expect(header.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  it("has no select-all for a single backup", async () => {
    holdsInData(PLAIN);
    await show();
    expect(screen.queryAllByLabelText("modal.backup.select_section")).toEqual([]);
  });
});

describe("VaultBackupsModal delete", () => {
  it("names each backup it will delete in one sentence", async () => {
    await show();
    fireEvent.click(sectionBoxes()[0]);
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.delete_selected" }));

    expect(listParams.some((entry) => entry.key === "modal.backup.delete_list")).toBe(true);
    const names = screen
      .getAllByText(/-notes\.zip$/)
      .filter((node) => node.tagName === "SPAN" && node.className.includes("inline-block"));
    expect(names.map((node) => node.textContent)).toEqual([PIN.fileName, PLAIN.fileName]);
    expect(names[0].parentElement?.parentElement?.textContent).toBe(
      `modal.backup.delete_list${PIN.fileName}, ${PLAIN.fileName}`,
    );
  });

  it("opens the backup's ⋯ menu on right-click without toggling its checkbox", async () => {
    await show();
    const checkbox = within(row(PLAIN)).getByRole("checkbox") as HTMLInputElement;
    const checked = checkbox.checked;
    expect(fireEvent.contextMenu(screen.getByText(PLAIN.fileName))).toBe(false);
    expect(rowButton(PLAIN, "action.row_options").getAttribute("aria-expanded")).toBe("true");
    expect(checkbox.checked).toBe(checked);
    expect(screen.getByText("modal.backup.rename")).toBeDefined();
  });

  it("keeps a row to its pin, then its ⋯ menu at the end, and the menu opens the folder", async () => {
    await show();
    const buttons = within(row(PLAIN)).getAllByRole("button");
    expect(
      buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent),
    ).toEqual(["modal.backup.pin", "action.row_options"]);
    // A pinned one has no pin to press: its ⋯ menu stays in the same place.
    expect(within(row(PIN)).queryByRole("button", { name: "modal.backup.pin" })).toBeNull();
    expect(rowAction(PLAIN, "action.open_folder").disabled).toBe(false);
  });

  it("keeps Delete alone under More options of that menu", async () => {
    await show({ onCreateVaultFromBackup: () => {} });
    fireEvent.click(rowButton(PLAIN, "action.row_options"));
    const entries = () =>
      [...document.querySelectorAll("[role^=menuitem]")].map((entry) => entry.textContent);
    const first = [
      "action.create_vault_from_backup",
      "modal.backup.rename",
      "modal.backup.move",
      "modal.backup.export",
      "action.open_folder",
    ];
    expect(entries()).toEqual([...first, "app.menu.more"]);
    pressMoreOptions();
    expect(entries()).toEqual([...first, "action.delete"]);
  });

  it("confirms with the vault ID and the count, names the vault's Overwriting mode, and puts the delete in the queue", async () => {
    const onDelete = vi.fn((_keys: readonly string[], _mode: DeleteMode, _now: boolean) => true);
    listParams.length = 0;
    await show({ onDelete, vaultRow: { ...vault, overwrite: "none" } });
    expect(screen.queryByText("modal.backup.delete_locked")).toBeNull();
    fireEvent.click(rowAction(PLAIN, "action.delete"));

    const field = screen.getByLabelText<HTMLInputElement>("modal.backup.delete_confirm");
    const confirmation = within(field.parentElement as HTMLElement);
    // No choice here: the setting decides, and the line names it.
    expect(confirmation.queryAllByRole("radio")).toEqual([]);
    expect(confirmation.getByText("modal.delete_mode.in_use")).not.toBeNull();
    expect(listParams).toContainEqual({
      key: "modal.delete_mode.in_use",
      params: { mode: "modal.delete_mode.none.title" },
    });
    expect(confirmation.getByText("notes_1")).not.toBeNull();
    const confirm = confirmation.getByRole<HTMLButtonElement>("button", { name: "action.delete" });
    fireEvent.change(field, { target: { value: "notes" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(field, { target: { value: " Notes_1 " } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(onDelete).toHaveBeenCalledWith([PLAIN_KEY], "none", false);
    expect(screen.queryByLabelText("modal.backup.delete_confirm")).toBeNull();
  });

  it("goes by Overwrite the keys when the row names no setting", async () => {
    const onDelete = vi.fn((_keys: readonly string[], _mode: DeleteMode, _now: boolean) => true);
    listParams.length = 0;
    await show({ onDelete });
    fireEvent.click(rowAction(PLAIN, "action.delete"));
    expect(listParams).toContainEqual({
      key: "modal.delete_mode.in_use",
      params: { mode: "modal.delete_mode.keys.title" },
    });
    const field = screen.getByLabelText<HTMLInputElement>("modal.backup.delete_confirm");
    fireEvent.change(field, { target: { value: "notes_1" } });
    fireEvent.click(
      within(field.parentElement as HTMLElement).getByRole("button", { name: "action.delete" }),
    );
    expect(onDelete).toHaveBeenCalledWith([PLAIN_KEY], "keys", false);
  });

  it("holds Delete, with the line, while deleting backups is not allowed", async () => {
    await show({ deleteAllowed: false });
    expect(screen.getByText("modal.backup.delete_locked")).not.toBeNull();
    fireEvent.click(sectionBoxes()[0]);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "modal.backup.delete_selected" })
        .disabled,
    ).toBe(true);
    expect(rowAction(PLAIN, "action.delete").disabled).toBe(true);
  });

  it("shows the backups a delete covers as deleting or queued, and holds them from every action", async () => {
    const deleteQueue: DeleteQueueView = {
      running: runningBackupDelete([PIN_KEY]),
      waiting: [{ ...backupDelete([PLAIN_KEY]), id: "wait-1" }],
      deleteNowOffered: true,
    };
    await show({ deleteQueue, onCreateVaultFromBackup: () => {} });
    expect(within(row(PIN)).getByText("vault.status.deleting")).not.toBeNull();
    expect(within(row(PLAIN)).getByText("vault.status.queued")).not.toBeNull();
    expect(rowBox(PLAIN).disabled).toBe(true);
    expect(screen.queryAllByLabelText("modal.backup.select_section")).toHaveLength(0);
    expect(rowButton(PLAIN, "modal.backup.pin").disabled).toBe(true);
    const menu = within(rowMenu(PLAIN));
    for (const name of [
      "action.create_vault_from_backup",
      "modal.backup.rename",
      "modal.backup.export",
      "action.delete",
    ]) {
      expect(menu.getByText(name).closest("button")?.disabled).toBe(true);
    }
  });

  it("lists this vault's deletes under the list in queue order: Delete now while it applies, and Cancel on each waiting one", async () => {
    const onDeleteNow = vi.fn();
    const onCancelDelete = vi.fn();
    await show({
      deleteQueue: {
        running: runningBackupDelete([PIN_KEY]),
        waiting: [{ ...backupDelete([PLAIN_KEY]), id: "wait-1" }],
        deleteNowOffered: true,
      },
      onDeleteNow,
      onCancelDelete,
    });
    expect(screen.getAllByText("modal.backup.deleting_count_one")).toHaveLength(2);
    expect(screen.getByText("modal.delete.queued_note")).not.toBeNull();
    const deleteNow = screen.getByRole("button", { name: "action.delete_now" });
    const cancel = screen.getByRole("button", { name: "action.cancel" });
    expect(follows(deleteNow, cancel)).toBe(true);

    fireEvent.click(cancel);
    expect(onCancelDelete).toHaveBeenCalledWith("wait-1");
    fireEvent.click(deleteNow);
    expect(screen.getByText("modal.delete_now.title_backups")).not.toBeNull();
    expect(onDeleteNow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "modal.delete_now.confirm" }));
    expect(onDeleteNow).toHaveBeenCalledOnce();
  });

  it.each(["notes", "work"])(
    "dismisses Delete now when the next job starts in %s",
    async (vaultId) => {
      const onDeleteNow = vi.fn();
      const onExport = vi.fn();
      const modal = (running: DeleteQueueView["running"]) =>
        createElement(Harness, {
          onExport,
          onDeleteNow,
          deleteQueue: { running, waiting: [], deleteNowOffered: true },
        });
      const { rerender } = render(modal(runningBackupDelete([PIN_KEY])));
      await screen.findByText(PLAIN.fileName);
      fireEvent.click(screen.getByRole("button", { name: "action.delete_now" }));
      expect(screen.getByText("modal.delete_now.title_backups")).not.toBeNull();

      rerender(modal(runningBackupDelete([PLAIN_KEY], { id: "run-2", vaultId })));
      const closing = screen.queryByText("modal.delete_now.confirm");
      if (closing) fireEvent.click(closing);
      await waitFor(() => expect(screen.queryByText("modal.delete_now.title_backups")).toBeNull());
      expect(onDeleteNow).not.toHaveBeenCalled();
      if (vaultId === "notes") {
        fireEvent.click(screen.getByRole("button", { name: "action.delete_now" }));
        fireEvent.click(screen.getByRole("button", { name: "modal.delete_now.confirm" }));
        expect(onDeleteNow).toHaveBeenCalledOnce();
      }
    },
  );

  it("offers no Delete now once it does not apply, and shows no other vault's delete", async () => {
    await show({
      deleteQueue: {
        running: runningBackupDelete([PIN_KEY], { mode: "none" }),
        waiting: [{ ...backupDelete(["data/rotating/other.zip"]), vaultId: "work", id: "wait-2" }],
        deleteNowOffered: false,
      },
    });
    expect(screen.getAllByText("modal.backup.deleting_count_one")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "action.delete_now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "action.cancel" })).toBeNull();
  });

  it("finishes the deletes that did not finish: Continue, or Delete now after its window", async () => {
    const onDelete = vi.fn((_keys: readonly string[], _mode: DeleteMode, _now: boolean) => true);
    holds([defaultFolder([PLAIN], { deleting: [LEFT] })]);
    await show({ onDelete });
    expect(screen.getByText("modal.backup.unfinished_notice_one")).not.toBeNull();
    expect(screen.getByText("vault.status.delete_unfinished")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "action.continue_delete" }));
    expect(onDelete).toHaveBeenLastCalledWith([LEFT.key], "all", false);
    fireEvent.click(screen.getByRole("button", { name: "action.delete_now" }));
    fireEvent.click(screen.getByRole("button", { name: "modal.delete_now.confirm" }));
    expect(onDelete).toHaveBeenLastCalledWith([LEFT.key], "all", true);
  });

  it("holds Continue while deleting is not allowed, and offers no Delete now when none overwrites", async () => {
    holds([defaultFolder([PLAIN], { deleting: [{ ...LEFT, mode: "none" }] })]);
    await show({ deleteAllowed: false });
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "action.continue_delete" }).disabled,
    ).toBe(true);
    expect(screen.queryByRole("button", { name: "action.delete_now" })).toBeNull();
  });

  it("shows a zip whose delete the queue runs as deleting, with no notice", async () => {
    holds([defaultFolder([PLAIN], { deleting: [LEFT] })]);
    await show({
      deleteQueue: {
        running: runningBackupDelete([LEFT.key]),
        waiting: [],
        deleteNowOffered: true,
      },
    });
    expect(screen.queryByText("modal.backup.unfinished_notice_one")).toBeNull();
    const left = screen.getByText(LEFT.fileName).closest("li") as HTMLElement;
    expect(within(left).getByText("vault.status.deleting")).not.toBeNull();
  });
});

describe("VaultBackupsModal places", () => {
  it("shows a folder and a tier only when they hold backups", async () => {
    holds([driveFolder([]), defaultFolder([PLAIN])], IN_DRIVE);
    await show();

    expect(screen.getByText("folder_list.choice.default")).toBeTruthy();
    expect(screen.queryByText("Travel drive")).toBeNull();
    expect(screen.getByText("modal.backup.section.rotating")).toBeTruthy();
    expect(screen.queryByText("modal.backup.section.pinned")).toBeNull();
  });

  it("puts each backup in its own folder, called by its name, with its path and device", async () => {
    holds([driveFolder([ON_DRIVE]), defaultFolder([PLAIN])], IN_DRIVE);
    await show();

    const heading = screen.getByText("Travel drive");
    const badge = await screen.findByText("folder_list.badge.in_use");
    expect(heading.closest("button")?.contains(badge)).toBe(true);
    const folder = screen.getByText("/mnt/drive/upriv-backups/notes");
    expect(follows(folder, row(ON_DRIVE))).toBe(true);
    expect(follows(row(ON_DRIVE), screen.getByText("folder_list.choice.default"))).toBe(true);
    expect(within(row(ON_DRIVE)).queryByText(ON_DRIVE.path)).toBeNull();
    expect(screen.getByText("modal.backup.folder.written_by")).toBeTruthy();
    expect(screen.queryByText("modal.backup.folder.not_in_use")).toBeNull();
  });

  it("calls a folder with no name by where it is", async () => {
    holds([defaultFolder([PLAIN]), driveFolder([ON_DRIVE], {}, { name: "" })]);
    await show();

    expect(screen.getByText("modal.backup.title · drive")).toBeTruthy();
  });

  it("says Upriv no longer writes to a folder that is not in use", async () => {
    holds([defaultFolder([PLAIN]), driveFolder([ON_DRIVE])]);
    await show();

    expect(screen.getByText("modal.backup.folder.not_in_use")).toBeTruthy();
  });

  it("shows the folders that answered while one does not, whose place a skeleton holds", async () => {
    let answer: (listing: BackupFolderListing) => void = () => undefined;
    const slow = driveFolder([ON_DRIVE]);
    holds([slow, defaultFolder([PLAIN])], IN_DRIVE);
    const { listFolder } = services.backups as unknown as BackupFolderReader;
    Object.assign(services.backups, {
      listFolder: (id: string, folder: string) =>
        folder === "f2"
          ? new Promise<BackupFolderListing>((resolve) => (answer = resolve))
          : listFolder(id, folder),
    });
    await show();

    expect(screen.getByText("Travel drive")).toBeTruthy();
    expect(screen.getByRole("status", { name: "modal.backup.loading" })).toBeTruthy();
    expect(rowAction(PLAIN, "action.delete").disabled).toBe(false);

    await act(async () => answer(slow.listing));
    expect(row(ON_DRIVE)).toBeTruthy();
    expect(screen.queryByRole("status", { name: "modal.backup.loading" })).toBeNull();
  });

  it("keeps the list, what is selected, and the open panel while it reads again", async () => {
    const onExport = vi.fn();
    const { rerender } = render(createElement(Harness, { onExport }));
    await screen.findByText(PLAIN.fileName);
    fireEvent.click(rowBox(PIN));
    fireEvent.click(rowAction(PLAIN, "modal.backup.rename"));
    fireEvent.change(screen.getByLabelText("modal.backup.rename_label"), {
      target: { value: "Trip" },
    });

    let answer: () => void = () => undefined;
    const again = new Promise<BackupFolderListing>((resolve) => {
      answer = () => resolve(defaultFolder([PIN, PLAIN]).listing);
    });
    Object.assign(services.backups, { listFolder: () => again });
    rerender(createElement(Harness, { onExport, listRefreshToken: 1 }));
    const stays = () => {
      expect(rowBox(PIN).checked).toBe(true);
      expect(within(row(PLAIN)).getByDisplayValue("Trip")).toBeTruthy();
    };
    stays();
    await act(async () => answer());
    stays();
  });

  it("says why one folder failed, and asks that one alone again", async () => {
    holds([driveFolder([ON_DRIVE]), defaultFolder([PLAIN])], IN_DRIVE);
    const { listFolder } = services.backups as unknown as BackupFolderReader;
    const asked = vi.fn(async (id: string, folder: string) =>
      folder === "f2" && asked.mock.calls.length < 3
        ? Promise.reject(new Error("io_error"))
        : listFolder(id, folder),
    );
    Object.assign(services.backups, { listFolder: asked });
    await show();
    expect((await screen.findByRole("alert")).textContent).toBe("modal.backup.folder.load_failed");
    expect(screen.queryByRole("button", { name: "modal.backup.folder.forget" })).toBeNull();

    asked.mockClear();
    Object.assign(services.backups, { listFolder });
    fireEvent.click(screen.getByRole("button", { name: "action.retry" }));
    await screen.findByText(ON_DRIVE.fileName);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why the folders could not be named, and keeps Back up now", async () => {
    const { folders } = services.backups as unknown as BackupFolderReader;
    Object.assign(services.backups, { folders: async () => Promise.reject(new Error("io_error")) });
    render(createElement(Harness, { onExport: () => {} }));
    expect((await screen.findByRole("alert")).textContent).toBe("modal.backup.load_failed");
    expect(screen.getByRole("button", { name: "modal.backup.backup_now" })).toBeTruthy();

    Object.assign(services.backups, { folders });
    fireEvent.click(screen.getByRole("button", { name: "action.retry" }));
    await screen.findByText(PLAIN.fileName);
  });

  it("keeps Back up now and says so when there are no backups", async () => {
    holdsInData();
    render(createElement(Harness, { onExport: () => {} }));

    expect(await screen.findByText("modal.backup.empty")).toBeTruthy();
    expect(screen.getByRole("button", { name: "modal.backup.backup_now" })).toBeTruthy();
    expect(screen.queryByText("folder_list.choice.default")).toBeNull();
  });

  it("shows a folder that cannot be reached with Retry and Forget", async () => {
    const forgetFolder = vi.fn(async () => undefined);
    services.backups.forgetFolder = forgetFolder;
    holds([
      defaultFolder([PLAIN]),
      driveFolder([], { path: "/mnt/gone/upriv-backups/notes", status: "missing" }),
    ]);
    await show();

    expect(screen.getByRole("alert").textContent).toContain("folder_list.status.missing");
    expect(screen.getByText("/mnt/gone/upriv-backups/notes")).toBeTruthy();
    expect(screen.getByRole("button", { name: "action.retry" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.folder.forget" }));
    await waitFor(() => expect(forgetFolder).toHaveBeenCalledWith("notes", "f2"));
  });

  it("says nothing about a folder that works", async () => {
    holds([driveFolder([ON_DRIVE]), defaultFolder([PLAIN])], IN_DRIVE);
    await show();

    expect(screen.queryByRole("button", { name: "action.retry" })).toBeNull();
  });

  it("offers no Open folder for a backup whose folder does not answer", async () => {
    holds([defaultFolder([PLAIN]), driveFolder([ON_DRIVE], { status: "missing" })]);
    await show();

    expect(within(rowMenu(ON_DRIVE)).queryByText("action.open_folder")).toBeNull();
    expect(within(rowMenu(PLAIN)).queryByText("action.open_folder")).not.toBeNull();
  });
});

describe("VaultBackupsModal one panel", () => {
  const FIELDS = {
    "modal.backup.move": "modal.backup.move_to",
    "modal.backup.export": "modal.export_folder.label",
    "modal.backup.rename": "modal.backup.rename_hint",
    "action.delete": "modal.backup.delete_confirm",
  } as const;
  /** The actions whose panel shows now. */
  const open = () =>
    Object.entries(FIELDS).flatMap(([action, text]) => (screen.queryByText(text) ? [action] : []));

  it("opens each in place of the other, and closes it when pressed again", async () => {
    await show();
    const actions = Object.keys(FIELDS);
    for (const action of [...actions, ...actions.reverse()]) {
      if (open()[0] === action) continue;
      fireEvent.click(rowAction(PLAIN, action));
      expect(open()).toEqual([action]);
    }
    fireEvent.click(rowAction(PLAIN, open()[0]));
    expect(open()).toEqual([]);
  });

  it("goes from one of a row to one of the selection, which locks the selection", async () => {
    await show();
    fireEvent.click(rowAction(PLAIN, "modal.backup.export"));
    fireEvent.click(rowBox(PIN));
    expect(open()).toEqual(["modal.backup.export"]);

    const moveSelected = screen.getByRole("button", { name: "modal.backup.move_selected" });
    fireEvent.click(moveSelected);
    expect(open()).toEqual(["modal.backup.move"]);
    expect(moveSelected.getAttribute("aria-expanded")).toBe("true");
    expect(rowBox(PLAIN).disabled).toBe(true);
    expect(sectionBoxes()[0].disabled).toBe(true);

    fireEvent.click(moveSelected);
    expect(open()).toEqual([]);
    expect(rowBox(PLAIN).disabled).toBe(false);
  });

  it("starts each delete confirmation with nothing typed", async () => {
    await show();
    fireEvent.click(rowAction(PLAIN, "action.delete"));
    fireEvent.change(screen.getByLabelText("modal.backup.delete_confirm"), {
      target: { value: "notes_1" },
    });
    fireEvent.click(rowAction(PIN, "action.delete"));
    expect(screen.getByLabelText<HTMLInputElement>("modal.backup.delete_confirm").value).toBe("");
  });
});

describe("VaultBackupsModal pin", () => {
  it("pins a backup from its row", async () => {
    const pin = vi.fn(async () => undefined);
    Object.assign(services.backups, { pin });
    await show();
    fireEvent.click(rowButton(PLAIN, "modal.backup.pin"));
    await waitFor(() => expect(pin).toHaveBeenCalledExactlyOnceWith("notes", PLAIN_KEY));
  });

  it("pins what is selected and not pinned yet, and offers no pin with only pinned ones", async () => {
    const pin = vi.fn(async () => undefined);
    Object.assign(services.backups, { pin });
    await show();
    fireEvent.click(rowBox(PIN));
    expect(screen.queryByRole("button", { name: "modal.backup.pin_selected" })).toBeNull();
    fireEvent.click(rowBox(PLAIN));
    fireEvent.click(screen.getByRole("button", { name: "modal.backup.pin_selected" }));
    await waitFor(() => expect(pin).toHaveBeenCalledExactlyOnceWith("notes", PLAIN_KEY));
  });
});

describe("VaultBackupsModal rename", () => {
  it("names a backup from its row", async () => {
    const renameBackup = vi.fn(async () => PLAIN);
    services.backups.renameBackup = renameBackup;
    await show();

    fireEvent.click(rowAction(PLAIN, "modal.backup.rename"));
    const field = within(row(PLAIN)).getByLabelText("modal.backup.rename_label");
    fireEvent.change(field, { target: { value: "  Trip  " } });
    fireEvent.click(rowButton(PLAIN, "modal.backup.rename_save"));
    await waitFor(() => expect(renameBackup).toHaveBeenCalledWith("notes", PLAIN_KEY, "Trip"));
  });

  it("stops taking characters at the 80 a backup's name holds", async () => {
    await show();

    fireEvent.click(rowAction(PLAIN, "modal.backup.rename"));
    const field = within(row(PLAIN)).getByLabelText<HTMLInputElement>("modal.backup.rename_label");
    fireEvent.change(field, { target: { value: "x".repeat(81) } });
    expect(field.value).toBe("x".repeat(80));
    expect(rowButton(PLAIN, "modal.backup.rename_save").disabled).toBe(false);
  });

  it("stops taking characters at the room its folder's path leaves", async () => {
    const NARROW = backupEntry("20260102000000", { nameRoom: { units: 6, bytes: 227 } });
    holdsInData(PLAIN, NARROW);
    await show();

    fireEvent.click(rowAction(NARROW, "modal.backup.rename"));
    const field = within(row(NARROW)).getByLabelText<HTMLInputElement>("modal.backup.rename_label");
    fireEvent.change(field, { target: { value: "Before the trip" } });
    expect(field.value).toBe("Before");
  });

  it("says when its folder's path leaves no room for a name", async () => {
    const NONE = backupEntry("20260103000000", { nameRoom: { units: 0, bytes: 227 } });
    holdsInData(PLAIN, NONE);
    await show();

    fireEvent.click(rowAction(NONE, "modal.backup.rename"));
    const field = within(row(NONE)).getByLabelText<HTMLInputElement>("modal.backup.rename_label");
    fireEvent.change(field, { target: { value: "Trip" } });
    expect(field.value).toBe("");
    expect(within(row(NONE)).getByText("modal.backup.rename_no_room")).toBeTruthy();
  });
});

describe("VaultBackupsModal row metadata and notices", () => {
  it("marks only the backups that are not on record here", async () => {
    const other = backupEntry("20260405120000", { onRecord: false });
    holdsInData(PLAIN, other);
    await show();
    expect(within(row(PLAIN)).queryByText("modal.backup.not_on_record")).toBeNull();
    expect(within(row(other)).getByText("modal.backup.not_on_record")).toBeTruthy();
  });

  it("shows each backup's vault id and unlock effort and password notices", async () => {
    const STRONGER = backupEntry("20260405120000", { strongerUnlock: true });
    const WEAKER_AND_PW = backupEntry("20260404120000", {
      weakerUnlock: true,
      differentPassword: true,
    });
    holdsInData(PLAIN, STRONGER, WEAKER_AND_PW);
    await show();

    expect(within(row(PLAIN)).getByText("notes")).toBeTruthy();
    expect(within(row(PLAIN)).queryByText("modal.backup.different_password")).toBeNull();
    expect(within(row(STRONGER)).getByText("modal.backup.stronger_unlock")).toBeTruthy();
    expect(within(row(STRONGER)).queryByText("modal.backup.different_password")).toBeNull();
    expect(within(row(WEAKER_AND_PW)).getByText("modal.backup.weaker_unlock")).toBeTruthy();
    expect(within(row(WEAKER_AND_PW)).getByText("modal.backup.different_password")).toBeTruthy();
  });
});
