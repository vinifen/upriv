import {
  Children,
  createElement,
  forwardRef,
  useImperativeHandle,
  useReducer,
  type ReactElement,
  type ReactNode,
} from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  FILE_MANAGER_LONG_PRESS_MS,
  vaultWorkspaceReducer,
  type FileTreeNode,
  type VaultWorkspaceState,
} from "@upriv/shared";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileTreePanel, type RenameFieldHandle } from "../FileTreePanel";

const back = vi.hoisted(() => new Set<() => boolean>());

vi.mock("react-native", async () => {
  const { createElement, forwardRef } = await import("react");
  class Value {
    setValue() {}
    stopAnimation() {}
    interpolate() {
      return "0deg";
    }
  }
  return {
    Animated: { Value, View: "view" },
    BackHandler: {
      addEventListener: (_name: string, handler: () => boolean) => {
        back.add(handler);
        return { remove: () => back.delete(handler) };
      },
    },
    Easing: { linear: null },
    FlatList: forwardRef(function FlatList(
      {
        data,
        renderItem,
      }: {
        data: { path: string }[];
        renderItem: (row: { item: { path: string } }) => ReactNode;
      },
      ref,
    ) {
      const rows = data.map((item) =>
        createElement("item", { key: item.path }, renderItem({ item })),
      );
      return createElement("list", { ref }, rows);
    }),
    Pressable: "pressable",
    StyleSheet: {
      absoluteFillObject: {},
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
    },
    Text: "text",
    View: "view",
  };
});
vi.mock("@/components/icons", () => ({ Icon: "icon" }));
vi.mock("@/components/ui/AppTextInput", () => ({ AppTextInput: "input" }));
vi.mock("@/components/ui", () => ({
  Button: "button",
  Checkbox: "checkbox",
  DropdownMenu: forwardRef(function DropdownMenu(_props: object, ref) {
    useImperativeHandle(ref, () => ({ open: () => undefined }));
    return null;
  }),
  ElapsedTime: "elapsed",
  IconButton: "icon-button",
  JobStopButton: "stop",
}));
vi.mock("@/components/DeleteNowModal", () => ({ DeleteNowModal: "delete-now" }));
vi.mock("@/hooks/usePulseOpacity", () => ({ usePulseOpacity: () => 1 }));
vi.mock("@/lib/idleActivity", () => ({ noteIdleActivity: () => undefined }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: { onSurface: "#112233", onSurfaceVariant: "#112233" } }),
}));
vi.mock("../ExplorerActions", () => ({ ExplorerActions: "actions", TOOL_BUTTON_SIZE: 24 }));
vi.mock("../ExplorerSearch", () => ({
  ExplorerSearch: "search-field",
  ExplorerSearchToggle: "search-toggle",
}));
vi.mock("../useExplorerSearchFocus", () => ({ useExplorerSearchFocus: () => undefined }));

const NAMES = ["a.md", "b.md", "c.md", "docs"];
const TREE: FileTreeNode = {
  name: "Notes",
  type: "folder",
  children: NAMES.map((name) =>
    name === "docs" ? { name, type: "folder", children: [] } : { name, type: "file" },
  ),
};
const NOTHING: ReadonlySet<string> = new Set();
const ROW_HEIGHT = 30;
/** The root row comes first, then one row for each name. */
const rowY = (name: string) => (NAMES.indexOf(name) + 1.5) * ROW_HEIGHT;
const at = (name: string) => ({ nativeEvent: { pageX: 50, pageY: rowY(name) } });

const calls = {
  commitRename: vi.fn(),
  movePaths: vi.fn<(paths: readonly string[], folder: string) => Promise<boolean>>(),
  stopSelecting: vi.fn(),
  openFile: vi.fn(),
};
const renameFieldRef: { current: RenameFieldHandle | null } = { current: null };
let latest: VaultWorkspaceState;
let tree: ReactTestRenderer;

function Panel({
  workspace: initial,
  selecting,
  active,
}: {
  workspace: VaultWorkspaceState;
  selecting: boolean;
  active: boolean;
}) {
  const [workspace, dispatch] = useReducer(vaultWorkspaceReducer, initial);
  latest = workspace;
  const fm = {
    vaultId: "notes",
    displayTree: TREE,
    treeStatus: "ready",
    workspace,
    dispatch,
    selecting,
    explorerSearch: { toggle: () => undefined },
    explorerProblems: { problems: null, only: false, show: () => undefined },
    searchResults: { tree: null, failed: false, truncated: false },
    failedFolders: NOTHING,
    folderPresence: null,
    pendingImportPaths: NOTHING,
    processingImportPaths: NOTHING,
    osFolderAvailable: false,
    unclaimed: { summary: null },
    ...calls,
  } as unknown as FileManagerApi;
  return createElement(FileTreePanel, { fm, active, renameFieldRef });
}

function show(
  workspace: Partial<VaultWorkspaceState> = {},
  { selecting = false, active = true } = {},
) {
  act(() => {
    tree = create(
      createElement(Panel, {
        workspace: { ...createDefaultWorkspaceState(), ...workspace },
        selecting,
        active,
      }),
      {
        // Every view measures as its row; the explorer's own holds them all.
        createNodeMock: (element) => {
          const children = Children.toArray(
            (element.props as { children?: ReactNode }).children,
          ) as ReactElement<{ accessibilityLabel?: string }>[];
          const row = NAMES.findIndex((name) =>
            children.some((child) => child.props?.accessibilityLabel === `/${name}`),
          );
          const top = (row + 1) * ROW_HEIGHT;
          const height = row < 0 ? ROW_HEIGHT * (NAMES.length + 1) : ROW_HEIGHT;
          return {
            measure: (answer: (...sizes: number[]) => void) => answer(0, 0, 100, height, 0, top),
            scrollToIndex: () => {},
          };
        },
      },
    );
  });
}

const rowOf = (name: string) =>
  tree.root.find(
    (node) => (node.type as unknown) === "view" && node.props.accessibilityLabel === `/${name}`,
  );
const listShell = () =>
  tree.root.find((node) => (node.type as unknown) === "view" && !!node.props.onResponderMove);
const opacityOf = (name: string) =>
  (rowOf(name).parent!.props.style as { opacity?: number }[])[1]!.opacity;
const typesIn = (node: ReactTestInstance): string[] =>
  node.children.flatMap((child) =>
    typeof child === "string" ? [] : [String(child.type), ...typesIn(child)],
  );

/** Hold `from` until it is a drag, move to `to` when given, and lift the finger. */
async function hold(from: string, to?: string) {
  const row = rowOf(from);
  act(() => {
    row.props.onTouchStart(at(from));
    vi.advanceTimersByTime(FILE_MANAGER_LONG_PRESS_MS);
  });
  if (to)
    act(() => {
      listShell().props.onResponderMove(at(to));
    });
  const dimmed = NAMES.filter((name) => opacityOf(name) === 0.5);
  await act(async () => {
    row.props.onTouchEnd(at(to ?? from));
    listShell().props.onTouchEnd(at(to ?? from));
  });
  return dimmed;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  calls.movePaths.mockResolvedValue(true);
});
afterEach(() => {
  act(() => tree.unmount());
  vi.useRealTimers();
});

describe("leaving a name being typed", () => {
  const type = (text: string): void => {
    act(() => {
      tree.root.findByType("input" as never).props.onChangeText(text);
    });
  };

  it("saves it on a touch outside the field, whatever the keyboard does", () => {
    show({ renamingPath: "/a.md" });
    type("plan.md");
    act(() => renameFieldRef.current!.finish());
    expect(calls.commitRename).toHaveBeenCalledWith("/a.md", "plan.md", false);
  });

  it("drops one that cannot be a name", () => {
    show({ renamingPath: "/a.md" });
    type("a/b");
    act(() => renameFieldRef.current!.finish());
    expect(calls.commitRename).not.toHaveBeenCalled();
    expect(latest.renamingPath).toBeNull();
    expect(renameFieldRef.current).toBeNull();
  });

  it("is what Back does first", () => {
    show({ renamingPath: "/a.md" });
    type("plan.md");
    expect([...back].at(-1)!()).toBe(true);
    expect(calls.commitRename).toHaveBeenCalledWith("/a.md", "plan.md", false);
  });

  it("leaves Back alone in a file manager that is not on screen, and with no field", () => {
    show({ renamingPath: "/a.md" }, { active: false });
    expect(back.size).toBe(0);
    act(() => tree.unmount());
    show({ renamingPath: "/gone.md" });
    expect([...back].at(-1)!()).toBe(false);
  });
});

describe("a held press", () => {
  const GROUP = { selectedPaths: ["/a.md", "/b.md"], selectedPath: "/b.md" };

  it("drags the one row it is on", async () => {
    show({ selectedPaths: ["/a.md"], selectedPath: "/a.md" });
    expect(await hold("c.md", "docs")).toEqual(["c.md"]);
    expect(calls.movePaths).toHaveBeenCalledWith(["/c.md"], "/docs");
    expect(calls.stopSelecting).not.toHaveBeenCalled();
  });

  it("drags every selected item from one of them, and the selection ends", async () => {
    show(GROUP, { selecting: true });
    expect(await hold("a.md", "docs")).toEqual(["a.md", "b.md"]);
    expect(calls.movePaths).toHaveBeenCalledWith(["/a.md", "/b.md"], "/docs");
    expect(calls.stopSelecting).toHaveBeenCalledOnce();
  });

  it("keeps the selection when the move is refused, or is of a row outside it", async () => {
    calls.movePaths.mockResolvedValue(false);
    show(GROUP, { selecting: true });
    await hold("a.md", "docs");
    calls.movePaths.mockResolvedValue(true);
    await hold("c.md", "docs");
    expect(calls.movePaths).toHaveBeenLastCalledWith(["/c.md"], "/docs");
    expect(calls.stopSelecting).not.toHaveBeenCalled();
  });

  it("never moves a group into one of its own folders", async () => {
    show({ selectedPaths: ["/a.md", "/docs"], selectedPath: "/docs" }, { selecting: true });
    await hold("a.md", "docs");
    expect(calls.movePaths).not.toHaveBeenCalled();
  });

  it("toggles its row, as a tap does, when it never moved while selecting", async () => {
    show(GROUP, { selecting: true });
    await hold("c.md");
    expect(latest.selectedPaths).toEqual(["/a.md", "/b.md", "/c.md"]);
    expect(calls.movePaths).not.toHaveBeenCalled();
  });
});

describe("the toolbar", () => {
  const order = () =>
    typesIn(tree.root).filter((type) => type === "actions" || type === "search-field");
  const resize = (width: number): void => {
    const toolbar = tree.root.findByType("search-toggle" as never).parent!.parent!;
    act(() => {
      toolbar.props.onLayout({ nativeEvent: { layout: { width } } });
    });
  };

  it("keeps the search field under its one row, and above the actions once they wrap", () => {
    show({ explorerSearchOpen: true });
    resize(300);
    expect(order()).toEqual(["actions", "search-field"]);
    resize(120);
    expect(order()).toEqual(["search-field", "actions"]);
  });
});
