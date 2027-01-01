import { createElement, type ComponentProps, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackupDestination, VaultBackupEntry, VaultBackupListing } from "@upriv/shared";
import type { ToastState } from "@upriv/shared/react";
import type { DropdownMenuItem } from "@/components/ui";
import { VaultBackupsModal } from "../VaultBackupsModal";

const DRIVE = "/upriv-saf-tree/k1/upriv-backups/notes";
const DATA = "/upriv-saf-root/upriv-backups/notes";

const services = vi.hoisted(() => ({
  backups: { listBackups: vi.fn(), destinations: vi.fn() },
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
  SettingsAccordionSection: ({ children }: { children: ReactNode }) =>
    createElement("section", null, children),
  ThemedInput: "input",
}));
vi.mock("@/components/ui", () => ({
  Button: "button",
  Checkbox: "checkbox",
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
    saved: false,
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

const LISTING: VaultBackupListing = {
  sections: [
    { folder: "data", kind: "default" as const, path: DATA, device: null, entry: IN_DATA },
    {
      folder: "f2",
      kind: "in_use" as const,
      path: DRIVE,
      device: { id: "b".repeat(32), system: "android" as const },
      entry: ON_DRIVE,
    },
  ].map(({ entry: listed, ...section }) => ({
    ...section,
    status: "ok",
    entries: [listed],
    deleting: [],
    tooNewCount: 0,
    unreadableCount: 0,
  })),
};

const DESTINATIONS: BackupDestination[] = [
  {
    path: DRIVE,
    choice: { kind: "row", number: 1, place: 1, name: "Memory card", path: "/mnt/Memory-card" },
    folder: "content://com.android.externalstorage.documents/tree/1234-5678%3A",
  },
  { path: DATA, choice: { kind: "fixed", choice: "default" }, folder: null },
];

let tree: ReactTestRenderer;
afterEach(() => {
  act(() => tree.unmount());
  vi.clearAllMocks();
});

const onMove = vi.fn();

async function show(destinations = DESTINATIONS, listToast: ToastState | null = null) {
  services.backups.listBackups.mockResolvedValue(LISTING);
  services.backups.destinations.mockResolvedValue(destinations);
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
        canSaveNow: true,
        saveJob: null,
        closeBackup: null,
        onSaveNow: vi.fn(),
        onStopSave: vi.fn(),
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
    const onStopSave = vi.fn();
    const saveJob = {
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
          saveJob: { ...saveJob, queued: true },
          onStopSave,
        }),
      );
    });
    expect(all("stop")[0].cancel).toBe(true);
    expect(all("text").some((line) => line.children === "modal.backup.queued_note")).toBe(true);
    await act(async () => all("stop")[0].onStop());
    expect(onStopSave).toHaveBeenCalledOnce();
    await act(async () => {
      tree.update(
        createElement(VaultBackupsModal, {
          ...props,
          saveJob: { ...saveJob, id: "started", startedAt: 10 },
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

  it("keeps the end of each folder's path in sight", async () => {
    await show();
    expect(cutOf(DATA)).toEqual([[1, "head"]]);
    expect(cutOf(DRIVE)).toEqual([[1, "head"]]);
  });

  it("shows the list's toast, which the open window covers", async () => {
    const saved = { message: "Backup moved.", durationMs: 5000, id: 1 };
    await show(DESTINATIONS, saved);
    expect(all("toast").map(({ toast }) => toast)).toEqual([saved]);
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
      { value: DRIVE, label: "Memory card" },
      { value: DATA, label: "folder_list.choice.default" },
    ]);
    // Once in its section, once under the select.
    expect(cutOf(DRIVE)).toEqual([
      [1, "head"],
      [1, "head"],
    ]);

    act(() => {
      select().onChange(DATA);
    });
    expect(cutOf(DATA)).toHaveLength(2);
    await press("button", "modal.backup.move");
    expect(onMove).toHaveBeenCalledWith([ON_DRIVE.key], DATA);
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

  it("disables Move, in a row's menu and for what is selected, with no other folder set up", async () => {
    await show([DESTINATIONS[1]]);
    // The default folder holds the first backup and can take only the second.
    expect(menuEntries((item) => item.disabled)).toEqual([["modal.backup.move"], []]);
    const [inData] = all("checkbox").filter(({ label }) => label === IN_DATA.fileName);
    act(() => {
      inData.onChange();
    });
    const [move] = all("icon-button").filter(({ label }) => label === "modal.backup.move_selected");
    expect(move.disabled).toBe(true);
  });
});
