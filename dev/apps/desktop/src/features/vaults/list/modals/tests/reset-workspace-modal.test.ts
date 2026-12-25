/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RpcError,
  UPRIV_WORKSPACE_PATH,
  VAULT_ERROR_CODES,
  type VaultFileSystemService,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import {
  DEFAULT_WORKSPACE_SNAPSHOT_RAW,
  FileManagerProvider,
  useFileManager,
} from "@upriv/shared/react";
import { ResetWorkspaceModal } from "../ResetWorkspaceModal";

let currentFs: VaultFileSystemService;

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    locale: "en",
  }),
}));

vi.mock("@/platform/services", () => ({
  useVaultFileSystemService: () => currentFs,
}));

const OPEN_VAULT: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: "open",
  storageMode: "encrypted",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
};

function stubFs(overrides: Partial<VaultFileSystemService> = {}): VaultFileSystemService {
  return {
    resetSession: () => undefined,
    getTreeRevision: async () => 0,
    listFolders: async () => ({ revision: 0, problems: 0, folders: [] }),
    searchTree: async () => ({
      revision: 0,
      tree: { name: "", type: "folder", children: [] },
      truncated: false,
    }),
    listProblems: async () => [],
    statPaths: vi.fn(async () => new Map()),
    getFileContent: vi.fn(async () => null),
    isFileEditable: () => true,
    isFileViewable: () => true,
    isFileImage: () => false,
    readsByRange: () => false,
    readRange: async () => new Uint8Array(),
    setFileContent: vi.fn(async () => 1),
    createFile: async () => null,
    importFileFromBytes: async () => null,
    importFileFromOsPath: async () => null,
    importRoom: async () => null,
    createFolder: async () => null,
    ensureFolder: async () => null,
    renamePath: async () => null,
    deletePaths: async () => "failed",
    movePaths: async () => [],
    osPath: async () => {
      throw new Error("unused");
    },
    sendToFolder: async () => 0,
    removeFromFolder: async () => ({ removed: 0, kept: 0 }),
    syncPlainFolder: async () => undefined,
    getUnclaimed: async () => [],
    putBackUnclaimed: async () => ({ paths: [], revision: 0 }),
    deleteUnclaimed: async () => ({ revision: 0, stopped: false }),
    copyText: async () => undefined,
    previewFits: async () => ({ fits: true, size: 0, stamp: "" }),
    languageFromPath: () => "text",
    ...overrides,
  };
}

function Harness({
  fs,
  vault,
  pipelineListStatus = {},
  onClose = vi.fn(),
  onReset = vi.fn(),
  onReady,
}: {
  fs: VaultFileSystemService;
  vault: VaultListItem;
  pipelineListStatus?: VaultPipelineListStatus;
  onClose?: () => void;
  onReset?: () => void;
  onReady?: (fm: ReturnType<typeof useFileManager>) => void;
}) {
  function Inner({ children }: { children: ReactNode }) {
    const fm = useFileManager();
    onReady?.(fm);
    return createElement("div", null, children);
  }
  return createElement(FileManagerProvider, {
    fs,
    children: createElement(
      Inner,
      null,
      createElement(ResetWorkspaceModal, { vault, pipelineListStatus, onClose, onReset }),
    ),
  });
}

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

describe("ResetWorkspaceModal", () => {
  it("warns about unsaved tabs, writes default layout without statPaths, resets workspace, and calls onReset", async () => {
    const setFileContent = vi.fn(async () => 1);
    const statPaths = vi.fn(async () => new Map());
    currentFs = stubFs({ setFileContent, statPaths });
    const onReset = vi.fn();
    let fm!: ReturnType<typeof useFileManager>;

    render(
      createElement(Harness, {
        fs: currentFs,
        vault: OPEN_VAULT,
        onReset,
        onReady: (ctrl) => {
          fm = ctrl;
        },
      }),
    );

    act(() => {
      fm.openFromVault(OPEN_VAULT);
      fm.dispatchWorkspace("notes", { type: "open_file", path: "/a.md" });
      fm.dispatchWorkspace("notes", {
        type: "set_editor_draft",
        path: "/a.md",
        content: "draft",
        base: "",
      });
    });

    expect(await screen.findByText("modal.reset_workspace.unsaved_one")).toBeDefined();
    const resetBtn = screen.getByRole("button", {
      name: "modal.reset_workspace.action",
    }) as HTMLButtonElement;
    await waitFor(() => expect(resetBtn.disabled).toBe(false));

    fireEvent.click(resetBtn);
    await waitFor(() => expect(onReset).toHaveBeenCalledOnce());

    expect(statPaths).not.toHaveBeenCalled();
    expect(setFileContent).toHaveBeenCalledWith(
      "notes",
      UPRIV_WORKSPACE_PATH,
      DEFAULT_WORKSPACE_SNAPSHOT_RAW,
    );
    expect(fm.getEntry("notes")?.workspace.openTabs).toEqual([]);
    expect(fm.getEntry("notes")?.workspace.dirtyPaths).toEqual([]);
    expect(fm.getEntry("notes")?.layoutGeneration).toBe(1);
  });

  it("keeps the draft when a layout hold arrives while Reset waits for a save", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const setFileContent = vi.fn(async () => {
      await pending;
      return 1;
    });
    currentFs = stubFs({ setFileContent });
    const onReset = vi.fn();
    let fm!: ReturnType<typeof useFileManager>;
    render(
      createElement(Harness, {
        fs: currentFs,
        vault: OPEN_VAULT,
        onReset,
        onReady: (ctrl) => {
          fm = ctrl;
        },
      }),
    );
    act(() => {
      fm.openFromVault(OPEN_VAULT);
      fm.allowLayout("notes");
      fm.dispatchWorkspace("notes", { type: "open_file", path: "/draft.md" });
      fm.dispatchWorkspace("notes", {
        type: "set_editor_draft",
        path: "/draft.md",
        content: "keep",
        base: "",
      });
    });
    const save = fm.flushWorkspaceSnapshot("notes");
    await waitFor(() => expect(setFileContent).toHaveBeenCalledOnce());
    const resetBtn = screen.getByRole("button", {
      name: "modal.reset_workspace.action",
    }) as HTMLButtonElement;
    await waitFor(() => expect(resetBtn.disabled).toBe(false));
    fireEvent.click(resetBtn);
    fm.holdLayout("notes");
    await act(async () => {
      finish();
      await save;
    });
    expect(await screen.findByText("modal.reset_workspace.too_new")).toBeDefined();
    expect(onReset).not.toHaveBeenCalled();
    expect(setFileContent).toHaveBeenCalledOnce();
    expect(fm.getEntry("notes")?.workspace.dirtyPaths).toEqual(["/draft.md"]);
  });

  it("blocks when layout is too_new without holding it in FileManagerContext", async () => {
    currentFs = stubFs({
      getFileContent: vi.fn(async () => ({
        language: "text" as const,
        content: JSON.stringify({ format_version: 99 }),
      })),
    });
    let fm!: ReturnType<typeof useFileManager>;

    render(
      createElement(Harness, {
        fs: currentFs,
        vault: OPEN_VAULT,
        onReady: (ctrl) => {
          fm = ctrl;
        },
      }),
    );

    expect(await screen.findByText("modal.reset_workspace.too_new")).toBeDefined();
    expect(
      (screen.getByRole("button", { name: "modal.reset_workspace.action" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(fm.isLayoutHeld("notes")).toBe(false);
  });

  it("blocks while importing or when vault is closed, and preserves unsaved drafts on write failure", async () => {
    const setFileContent = vi.fn(async () => {
      throw new RpcError("io_error", "disk full");
    });
    currentFs = stubFs({ setFileContent });
    const onReset = vi.fn();
    let fm!: ReturnType<typeof useFileManager>;

    const { rerender } = render(
      createElement(Harness, {
        fs: currentFs,
        vault: OPEN_VAULT,
        onReset,
        onReady: (ctrl) => {
          fm = ctrl;
        },
      }),
    );

    act(() => {
      fm.openFromVault(OPEN_VAULT);
      fm.dispatchWorkspace("notes", { type: "open_file", path: "/a.md" });
      fm.dispatchWorkspace("notes", {
        type: "set_editor_draft",
        path: "/a.md",
        content: "keep",
        base: "",
      });
      fm.setImportInFlight("notes", true);
    });

    expect(await screen.findByText("modal.reset_workspace.importing")).toBeDefined();
    expect(
      (screen.getByRole("button", { name: "modal.reset_workspace.action" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    act(() => fm.setImportInFlight("notes", false));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "modal.reset_workspace.action" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );

    // Failed write keeps unsaved RAM draft untouched and shows error.
    fireEvent.click(screen.getByRole("button", { name: "modal.reset_workspace.action" }));
    expect(await screen.findByRole("alert")).toBeDefined();
    expect(onReset).not.toHaveBeenCalled();
    expect(fm.getEntry("notes")?.workspace.dirtyPaths).toEqual(["/a.md"]);

    // Closing vault blocks with closed message.
    rerender(
      createElement(Harness, {
        fs: currentFs,
        vault: { ...OPEN_VAULT, session: null },
        onReset,
      }),
    );
    expect(screen.getByText("modal.reset_workspace.closed")).toBeDefined();
  });

  it("blocks as closed when initial layout read returns vault_not_open", async () => {
    currentFs = stubFs({
      getFileContent: vi.fn(async () => {
        throw new RpcError(VAULT_ERROR_CODES.VAULT_NOT_OPEN, "closed");
      }),
    });

    render(createElement(Harness, { fs: currentFs, vault: OPEN_VAULT }));
    expect(await screen.findByText("modal.reset_workspace.closed")).toBeDefined();
  });
});
