import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VaultListItem } from "@upriv/shared";
import {
  DataFolderDeleteProvider,
  useDataFolderDelete,
  type StagedDataFolderDelete,
  type WorkspaceResetBlock,
} from "@upriv/shared/react";
import { DataFolderDeletePanel } from "@/features/app/data-folder/DataFolderDeletePanel";
import { ResetWorkspaceModal } from "../ResetWorkspaceModal";

const state = vi.hoisted(() => ({
  service: { deleteProbe: vi.fn(), deleteDataFolder: vi.fn() },
  reset: vi.fn(),
  unsaved: 0,
  blocked: null as WorkspaceResetBlock | null,
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/icons", () => ({
  Icon: "icon",
}));
vi.mock("@/components/ui", () => ({
  Modal: ({ children, footer }: { children: ReactNode; footer: ReactNode }) =>
    createElement("section", null, children, footer),
  ModalFooterActions: "footer",
  Button: "button",
  JobProgressBar: "progress",
  Skeleton: "skeleton",
  SkeletonBar: "skeleton-bar",
  SkeletonCard: "skeleton-card",
}));
vi.mock("@/components/folder-list", () => ({ shownPath: (path: string) => path }));
vi.mock("@/components/settings", () => ({
  DeleteModeChoice: "choice",
  FieldLabel: "label",
  SwitchRow: "switch",
  ThemedInput: "input",
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: { errorContainer: "#FF0000" }, typography: {} }),
}));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/platform/services", () => ({
  useDataFolderService: () => state.service,
  useVaultFileSystemService: () => ({}),
}));
vi.mock("@upriv/shared/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@upriv/shared/react")>()),
  useWorkspaceReset: () => ({
    checking: false,
    resetting: false,
    error: null,
    blocked: state.blocked,
    unsaved: state.unsaved,
    reset: state.reset,
  }),
}));

let tree: ReactTestRenderer;
afterEach(() => {
  act(() => tree.unmount());
  vi.clearAllMocks();
});
describe("Delete data folder on Android", () => {
  it.each([false, true])("waits for idle with a matching phrase (in use %s)", async (inUse) => {
    state.service.deleteProbe.mockResolvedValue({
      name: "Upriv",
      rowPath: "content://drive/tree/sd",
      confirmation: "target-id",
      vaults: 2,
      inUse,
      recorded: null,
      plainKept: [],
      hasOutsideBackups: false,
    });
    const stagedItems: StagedDataFolderDelete[] = [];
    let enqueue!: (items: readonly StagedDataFolderDelete[]) => boolean;
    function QueueProbe() {
      enqueue = useDataFolderDelete().enqueue;
      return null;
    }
    const props = {
      target: { row: 1, rowPath: "content://drive/tree/sd" },
      dataFolderExporting: false,
      onStage: (staged: StagedDataFolderDelete) => stagedItems.push(staged),
      onClose: vi.fn(),
    };
    const leaveDeletedDataFolder = vi.fn();
    state.service.deleteDataFolder.mockResolvedValue({ inUse, outsideKept: false, plainKept: 0 });
    const panel = (canDelete: boolean) =>
      createElement(DataFolderDeleteProvider, {
        dataFolderService: state.service,
        jobs: { status: async () => null, stop: vi.fn(), skipBackup: vi.fn(), hurry: vi.fn() },
        holdIntegrityReports: () => vi.fn(),
        leaveDeletedDataFolder,
        onToast: vi.fn(),
        formatOutcomeToast: () => "done",
        formatErrorToast: () => "failed",
        children: [
          createElement(QueueProbe, { key: "probe" }),
          createElement(DataFolderDeletePanel, { key: "panel", ...props, canDelete }),
        ],
      });
    await act(async () => {
      tree = create(panel(false));
    });
    act(() => {
      tree.root.findByType("input").props.onChangeText("Upriv_2");
    });
    const stageBtn = () => tree.root.findByProps({ label: "modal.data_folder_delete.stage" }).props;
    expect(stageBtn().disabled).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain("modal.data_folder_delete.hold_busy");
    act(() => {
      stageBtn().onPress();
    });
    expect(stagedItems).toHaveLength(0);
    act(() => tree.update(panel(true)));
    expect(stageBtn().disabled).toBe(false);
    act(() => {
      stageBtn().onPress();
    });
    expect(stagedItems).toHaveLength(1);
    expect(state.service.deleteDataFolder).not.toHaveBeenCalled();

    // Enqueueing on Apply / Continue starts the delete sequentially.
    await act(async () => {
      enqueue(stagedItems);
    });
    expect(state.service.deleteDataFolder).toHaveBeenCalledWith(
      expect.objectContaining({
        row: 1,
        confirmation: "target-id",
        mode: "keys",
        outsideBackups: false,
        now: false,
      }),
    );
    expect(leaveDeletedDataFolder).toHaveBeenCalledTimes(inUse ? 1 : 0);
  });
});
describe("Reset workspace on Android", () => {
  it.each([null, "importing", "too_new", "closed"] as const)(
    "shows the reset state %s",
    async (blocked) => {
      state.blocked = blocked;
      state.unsaved = blocked === "closed" ? 0 : 2;
      state.reset.mockResolvedValue(true);
      const onReset = vi.fn();
      const vault: VaultListItem = {
        id: "notes",
        displayName: "Notes",
        session: "open",
        storageMode: "encrypted",
        lastAccessedAt: "2026-06-01T12:00:00.000Z",
        lastAccessedWhen: "today",
      };
      act(() => {
        tree = create(
          createElement(ResetWorkspaceModal, {
            vault,
            pipelineListStatus: {},
            onClose: vi.fn(),
            onReset,
          }),
        );
      });
      const action = tree.root.findByProps({ label: "modal.reset_workspace.action" }).props;
      expect(action.disabled).toBe(blocked !== null);
      const body = JSON.stringify(tree.toJSON());
      if (blocked) expect(body).toContain("modal.reset_workspace." + blocked);
      if (state.unsaved) expect(body).toContain("modal.reset_workspace.unsaved");
      await act(async () => {
        action.onPress();
      });
      expect(onReset).toHaveBeenCalledTimes(blocked ? 0 : 1);
    },
  );
});
