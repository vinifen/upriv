import { createElement, type ComponentProps, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackupFolder, BackupFolderListing, VaultBackupEntry } from "@upriv/shared";
import type { ToastState } from "@upriv/shared/react";
import type { DropdownMenuItem } from "@/components/ui";
import { VaultBackupsModal } from "../VaultBackupsModal";

const DRIVE = "/upriv-saf-tree/k1/upriv-backups/notes";
const DATA = "/upriv-saf-root/upriv-backups/notes";

const services = vi.hoisted(() => ({
  backups: { folders: vi.fn(), folderInUse: vi.fn(), listFolder: vi.fn(), pin: vi.fn() },
}));

vi.mock("react-native", () => ({
  Pressable: "pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/icons", () => ({ Icon: "icon" }));
vi.mock("@/components/RevealPathButton", () => ({
  RevealPathButton: "reveal",
  useRevealFolder: () => ({ locate: () => null, open: () => undefined, toast: null }),
}));
vi.mock("@/components/DeleteNowModal", () => ({ DeleteNowModal: "delete-now" }));
vi.mock("@/components/folder-list", () => ({
  ListBadge: "badge",
  shownPath: (path: string) => `shown ${path}`,
}));
vi.mock("@/components/settings", () => ({
  SettingsAccordionSection: (section: { title: string; children: ReactNode }) =>
    createElement("section", { title: section.title }, section.children),
  ThemedInput: "input",
}));
vi.mock("@/components/ui", () => ({
  Button: "button",
  Checkbox: "checkbox",
  ContentSkeleton: "skeleton",
  DropdownMenu: "menu",
  IconButton: "icon-button",
  JobProgressBar: "progress",
  JobStopButton: "stop",
  Modal: (window: { children: ReactNode; footer: ReactNode; overlay: ReactNode }) =>
    createElement("section", null, window.children, window.footer, window.overlay),
  ModalFooterActions: "footer",
  Select: "select",
  Toast: "toast",
}));
vi.mock("@/components/ui/RevealScrollView", () => ({ RevealedView: "view" }));
vi.mock("../BackupExportPanel", () => ({ BackupExportFolderStep: "export-step" }));
vi.mock("../BackupJobProgress", () => ({ BackupJobProgress: "job-progress" }));
vi.mock("@/lib/errorMessages", () => ({
  mobileErrorI18nKey: (_error: unknown, key: string) => key,
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({
    colors: { accent: "#112233", vaultStatusRecovery: "#112233", surfaceContainerHigh: "#112233" },
    typography: {},
  }),
}));
vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    dateFormat: { locale: "en", timeFormat: "24h", dateOrder: "day" },
  }),
}));
vi.mock("@/platform/services", () => ({
  useBackupService: () => services.backups,
}));

function entry(key: string, path: string): VaultBackupEntry {
  return {
    key,
    stamp: "20260101000000",
    fileName: key.slice(key.lastIndexOf("/") + 1),
    name: "",
    vaultId: "notes",
    createdAt: "2026-01-01T00:00:00.000Z",
    sizeBytes: 1,
    pinned: false,
    path: `${path}/${key}`,
    weakerUnlock: false,
    strongerUnlock: false,
    differentPassword: false,
    onRecord: true,
    nameRoom: null,
  };
}

const IN_DATA = entry("data/rotating/20260101000000-notes.zip", DATA);
const ON_DRIVE = entry("f2/rotating/20260102000000-notes.zip", DRIVE);

const FOLDERS: BackupFolder[] = [
  {
    folder: "f2",
    path: DRIVE,
    name: "Memory card",
    device: { id: "b".repeat(32), system: "android" },
    recorded: true,
  },
  { folder: "data", path: DATA, name: "", device: null, recorded: true },
];

/** What a folder answers, holding `held`. */
function listing(folder: BackupFolder, held: VaultBackupEntry): BackupFolderListing {
  return {
    ...folder,
    status: "ok",
    entries: [held],
    deleting: [],
    tooNewCount: 0,
    unreadableCount: 0,
  };
}

let tree: ReactTestRenderer;
afterEach(() => {
  act(() => tree.unmount());
  vi.clearAllMocks();
});

const onMove = vi.fn();

async function show(order = ["f2", "data"], listToast: ToastState | null = null) {
  services.backups.folders.mockResolvedValue({ folders: FOLDERS, order });
  services.backups.folderInUse.mockResolvedValue({ folder: "f2", status: "ok" });
  services.backups.listFolder.mockImplementation(async (_vaultId: string, folder: string) =>
    folder === "f2" ? listing(FOLDERS[0], ON_DRIVE) : listing(FOLDERS[1], IN_DATA),
  );
  await act(async () => {
    tree = create(
      createElement(VaultBackupsModal, {
        vault: {
          id: "notes",
          displayName: "Notes",
          session: null,
          storageMode: "encrypted",
          lastAccessedWhen: "",
          lastAccessedAt: "",
        },
        open: true,
        canBackUpNow: true,
        backupJob: null,
        closeBackup: null,
        onBackUpNow: vi.fn(),
        onStopBackup: vi.fn(),
        onStopCloseBackup: vi.fn(),
        changeBackup: null,
        onStopChangeBackup: vi.fn(),
        listRefreshToken: 0,
        onClose: vi.fn(),
        exportFolder: { path: "", picking: false } as never,
        exportJob: null,
        onExport: vi.fn(),
        onExportBusy: vi.fn(),
        onStopExport: vi.fn(),
        moveJob: null,
        onMove,
        onStopMove: vi.fn(),
        listToast,
        onDismissListToast: vi.fn(),
        deleteAllowed: true,
        deleteQueue: { running: null, waiting: [], deleteNowOffered: false },
        onDelete: () => true,
        onCancelDelete: vi.fn(),
        onDeleteNow: vi.fn(),
      }),
    );
  });
}

/** The props of every `type` on the screen, in order. */
function all(type: string) {
  return tree.root.findAll((node) => (node.type as unknown) === type).map(({ props }) => props);
}

/** How each line that shows `path` is cut. */
function cutOf(path: string) {
  return all("text")
    .filter(({ children }) => children === `shown ${path}`)
    .map(({ numberOfLines, ellipsizeMode }) => [numberOfLines, ellipsizeMode]);
}

async function press(type: string, label: string) {
  const [button] = all(type).filter((props) => props.label === label);
  await act(async () => button.onPress());
}

describe("Backups on Android", () => {
  it("marks only the backups that are not on record here", async () => {
    const marks = () =>
      all("text").filter((line) => line.children === "modal.backup.not_on_record");
    await show();
    expect(marks()).toHaveLength(0);
    act(() => tree.unmount());
    ON_DRIVE.onRecord = false;
    try {
      await show();
      expect(marks()).toHaveLength(1);
    } finally {
      ON_DRIVE.onRecord = true;
    }
  });

  it("shows Cancel for the waiting backup and Stop when it starts", async () => {
    await show();
    const props = tree.root.props as ComponentProps<typeof VaultBackupsModal>;
    const onStopBackup = vi.fn();
    const backupJob = {
      vaultId: "notes",
      id: "waiting",
      progress: null,
      startedAt: null,
      stoppingSince: null,
    };
    await act(async () => {
      tree.update(
        createElement(VaultBackupsModal, {
          ...props,
          backupJob: { ...backupJob, queued: true },
          onStopBackup,
        }),
      );
    });
    expect(all("stop")[0].cancel).toBe(true);
    expect(all("text").some((line) => line.children === "modal.backup.queued_note")).toBe(true);
    await act(async () => all("stop")[0].onStop());
    expect(onStopBackup).toHaveBeenCalledOnce();
    await act(async () => {
      tree.update(
        createElement(VaultBackupsModal, {
          ...props,
          backupJob: { ...backupJob, id: "started", startedAt: 10 },
        }),
      );
    });
    expect(all("stop")[0].cancel).toBeFalsy();
  });

  it("invalidates Delete now when another backup delete starts in the same vault", async () => {
    await show();
    const props = tree.root.props as ComponentProps<typeof VaultBackupsModal>;
    const onDeleteNow = vi.fn();
    const start = async (id: string) => {
      const running = {
        kind: "backups" as const,
        id,
        vaultId: "notes",
        displayName: "Notes",
        keys: [id],
        mode: "keys" as const,
        now: false,
        startedAt: Date.now(),
        stoppingSince: null,
        progress: null,
      };
      await act(async () => {
        tree.update(
          createElement(VaultBackupsModal, {
            ...props,
            onDeleteNow,
            deleteQueue: { running, waiting: [], deleteNowOffered: true },
          }),
        );
      });
    };

    await start("first");
    await act(async () => all("job-progress")[0].action.props.onPress());
    expect(all("delete-now")[0].open).toBe(true);
    await start("second");
    expect(all("delete-now")[0].open).toBe(false);
    await act(async () => all("delete-now")[0].onConfirm());
    expect(onDeleteNow).not.toHaveBeenCalled();
  });

  it("calls each folder by its name, the one in use first", async () => {
    await show();
    const titles = all("section").flatMap(({ title }) => (title ? [title] : []));
    expect(titles).toEqual(["Memory card", "folder_list.choice.default"]);
  });

  it("shows the folders that answered while one does not, whose place a skeleton holds", async () => {
    await show();
    act(() => tree.unmount());
    const answers = services.backups.listFolder.getMockImplementation()!;
    const mount = show();
    services.backups.listFolder.mockImplementation((vaultId: string, folder: string) =>
      folder === "f2" ? new Promise(() => undefined) : answers(vaultId, folder),
    );
    await mount;
    expect(all("skeleton")).toHaveLength(1);
    expect(all("menu").map(({ label }) => label)).toEqual([IN_DATA.fileName]);
  });

  it("ends a row with its ⋯ menu, after its pin, which pins it", async () => {
    await show();
    const row = tree.root
      .findAll((node) => (node.type as unknown) === "view")
      .filter(({ children }) =>
        children.some((child) => typeof child !== "string" && (child.type as unknown) === "menu"),
      )[0];
    expect(row.children.map((child) => typeof child !== "string" && child.type)).toEqual([
      "icon-button",
      "menu",
    ]);
    await press("icon-button", "modal.backup.pin");
    expect(services.backups.pin).toHaveBeenCalledExactlyOnceWith("notes", ON_DRIVE.key);
  });

  it("keeps the end of each folder's path in sight", async () => {
    await show();
    expect(cutOf(DATA)).toEqual([[1, "head"]]);
    expect(cutOf(DRIVE)).toEqual([[1, "head"]]);
  });

  it("shows the list's toast, which the open window covers", async () => {
    const moved = { message: "Backup moved.", durationMs: 5000, id: 1 };
    await show(undefined, moved);
    expect(all("toast").map(({ toast }) => toast)).toEqual([moved]);
  });

  it("names the folders Move offers and shows where the chosen one is", async () => {
    await show();
    for (const { fileName } of [IN_DATA, ON_DRIVE]) {
      const [box] = all("checkbox").filter(({ label }) => label === fileName);
      act(() => {
        box.onChange();
      });
    }
    await press("icon-button", "modal.backup.move_selected");

    const select = () => all("select")[0];
    expect(select().options).toEqual([
      { value: "f2", label: "Memory card" },
      { value: "data", label: "folder_list.choice.default" },
    ]);
    // Once in its section, once under the select.
    expect(cutOf(DRIVE)).toEqual([
      [1, "head"],
      [1, "head"],
    ]);

    act(() => {
      select().onChange("data");
    });
    expect(cutOf(DATA)).toHaveLength(2);
    await press("button", "modal.backup.move");
    expect(onMove).toHaveBeenCalledWith([ON_DRIVE.key], "data");
  });

  /** The labels of the entries of each backup's menu that `matches`. */
  const menuEntries = (matches: (item: DropdownMenuItem) => boolean | undefined) =>
    all("menu").map(({ items }) =>
      (items as DropdownMenuItem[]).filter(matches).map(({ label }) => label),
    );

  it("keeps Delete alone under More options of a backup's menu", async () => {
    await show();
    expect(menuEntries((item) => item.more)).toEqual([["action.delete"], ["action.delete"]]);
    expect(menuEntries((item) => item.disabled)).toEqual([[], []]);
  });

  /** Presses the entry `label` of the first backup's menu. */
  const pressEntry = (label: string) =>
    act(async () => {
      const items = all("menu")[0].items as DropdownMenuItem[];
      items.find((item) => item.label === label)?.onSelect?.();
    });
  /** The entries of the first menu whose panel is open. */
  const openEntries = () => menuEntries((item) => item.checked)[0];

  it("opens one panel in place of the other, and closes it when pressed again", async () => {
    await show();
    for (const label of [
      "modal.backup.move",
      "modal.backup.export",
      "modal.backup.rename",
      "action.delete",
      "modal.backup.move",
    ]) {
      await pressEntry(label);
      expect(openEntries()).toEqual([label]);
      expect(all("select")).toHaveLength(label === "modal.backup.move" ? 1 : 0);
      expect(all("export-step")).toHaveLength(label === "modal.backup.export" ? 1 : 0);
      expect(all("input")).toHaveLength(
        label === "modal.backup.rename" || label === "action.delete" ? 1 : 0,
      );
    }
    await pressEntry("modal.backup.move");
    expect(openEntries()).toEqual([]);
  });

  it("disables Move, in a row's menu and for what is selected, with no other folder set up", async () => {
    await show(["data"]);
    // The default folder holds the second backup and can take only the first.
    expect(menuEntries((item) => item.disabled)).toEqual([[], ["modal.backup.move"]]);
    const [inData] = all("checkbox").filter(({ label }) => label === IN_DATA.fileName);
    act(() => {
      inData.onChange();
    });
    const [move] = all("icon-button").filter(({ label }) => label === "modal.backup.move_selected");
    expect(move.disabled).toBe(true);
  });
});
