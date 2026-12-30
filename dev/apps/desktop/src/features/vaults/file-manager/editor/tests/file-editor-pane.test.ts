/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultWorkspaceState, EDITOR_BLOCK_LINES } from "@upriv/shared";
import { I18nProvider } from "@/i18n";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileEditorPane } from "../FileEditorPane";

afterEach(cleanup);

function createMockFm(overrides: Partial<FileManagerApi> = {}) {
  const workspace = createDefaultWorkspaceState();
  workspace.openTabs = ["/notes.md"];
  workspace.activeTabPath = "/notes.md";

  const dispatch = vi.fn();
  const fm = {
    workspace,
    dispatch,
    saveFile: vi.fn(),
    getEditorContent: vi.fn((path: string) =>
      path === "/notes.md" ? "# Header\nHello world" : "",
    ),
    fileLoadError: vi.fn(() => null),
    fileProblem: vi.fn(() => null),
    isFileContentReady: vi.fn(() => true),
    isFileEditable: vi.fn(() => true),
    isFileViewable: vi.fn(() => true),
    isFileImage: vi.fn(() => false),
    rangedFile: vi.fn(() => null),
    isImportPending: vi.fn(() => false),
    isImportProcessing: vi.fn(() => false),
    editorImportStartedAt: null,
    stopImports: vi.fn(),
    showToast: vi.fn(),
    ...overrides,
  } as unknown as FileManagerApi;

  return { fm, dispatch };
}

describe("FileEditorPane preview notice", () => {
  function renderUnshown(overrides: Partial<FileManagerApi>) {
    const { fm } = createMockFm({ isFileViewable: vi.fn(() => false), ...overrides });
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );
  }

  it("offers the folder for a file a plain-text vault has not sent", async () => {
    const sendToFolder = vi.fn(async () => undefined);
    renderUnshown({
      folderPresence: new Map([["/notes.md", "none"]]),
      osFolderAvailable: true,
      sendToFolder,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Send to folder" }));
    expect(sendToFolder).toHaveBeenCalledWith(["/notes.md"]);
    expect(screen.queryByRole("button", { name: "Show in unlocked folder" })).toBeNull();
  });

  it("opens a file the folder holds from the disk", async () => {
    const openInSystemFileManager = vi.fn(async () => undefined);
    renderUnshown({
      folderPresence: new Map([["/notes.md", "all"]]),
      osFolderAvailable: true,
      openInSystemFileManager,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show in unlocked folder" }));
    expect(openInSystemFileManager).toHaveBeenCalledWith("/notes.md");
  });

  it("offers no way to the disk on an encrypted vault without a folder", async () => {
    renderUnshown({ folderPresence: null, osFolderAvailable: false });
    expect(await screen.findByText(/too large for the memory available/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send to folder" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show in unlocked folder" })).toBeNull();
  });
});

describe("FileEditorPane new file", () => {
  it("puts the cursor in the text of a file just named", async () => {
    const { fm, dispatch } = createMockFm();
    fm.workspace.fileStates = { "/notes.md": { markdownView: "source" } };
    fm.workspace.writeInPath = "/notes.md";
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );
    const text = await screen.findByRole("textbox", { name: /notes\.md/ });
    await waitFor(() => expect(document.activeElement).toBe(text));
    expect(dispatch).toHaveBeenCalledWith({ type: "write_in", path: null });
  });
});

describe("FileEditorPane viewers", () => {
  function renderTab(path: string, overrides: Partial<FileManagerApi>) {
    const { fm } = createMockFm(overrides);
    fm.workspace.openTabs = [path];
    fm.workspace.activeTabPath = path;
    const view = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );
    const rerender = (active: boolean) =>
      view.rerender(
        createElement(I18nProvider, {
          locale: "en",
          children: createElement(FileEditorPane, { fm, vaultName: "Personal", active }),
        }),
      );
    return { fm, rerender };
  }

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("plays a video tab from its stream, with no search, and pauses it when hidden", async () => {
    const { fm, rerender } = renderTab("/clips/trip.mp4", {
      isFileEditable: vi.fn(() => false),
      rangedFile: vi.fn(() => ({ size: 4096, stamp: "sha256:a" })),
      openMediaStream: vi.fn(async () => ({ token: "t", url: "upriv-media://stream/t" })),
      closeMediaStream: vi.fn(),
      saveMediaPosition: vi.fn(),
    });
    const video = await screen.findByLabelText("Play trip.mp4");
    expect(fm.openMediaStream).toHaveBeenCalledWith("/clips/trip.mp4");
    expect(screen.queryByRole("button", { name: /Find in file/ })).toBeNull();
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    pause.mockClear();
    rerender(false);
    expect(pause).toHaveBeenCalled();
    expect(screen.getByLabelText("Play trip.mp4")).toBe(video);
  });

  it("shows an image tab in the image viewer, whole", async () => {
    renderTab("/photos/beach.png", {
      isFileImage: vi.fn(() => true),
      isFileEditable: vi.fn(() => false),
      getEditorContent: vi.fn(() => "data:image/png;base64,AAAA"),
    });
    expect(await screen.findByRole("region", { name: "Preview beach.png" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Find in file/ })).toBeNull();
  });
});

describe("FileEditorPane file that cannot be read", () => {
  function renderProblem(problem: "missing" | "damaged") {
    const requestDelete = vi.fn();
    const { fm } = createMockFm({
      fileProblem: vi.fn(() => problem),
      isFileContentReady: vi.fn(() => false),
      requestDelete,
    });
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );
    return { requestDelete };
  }

  it("says what is wrong before any read lands, points to Backups, and offers Delete", async () => {
    const { requestDelete } = renderProblem("damaged");
    expect(await screen.findByText("This file can't be read")).toBeTruthy();
    expect(screen.getByText(/Part of “notes.md” is damaged/)).toBeTruthy();
    expect(screen.getByText(/create a new vault from that backup in Backups/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(requestDelete).toHaveBeenCalledWith(["/notes.md"]);
  });

  it("names missing data apart from damaged data", async () => {
    renderProblem("missing");
    expect(await screen.findByText(/data of “notes.md” is missing/)).toBeTruthy();
  });
});

describe("FileEditorPane", () => {
  it("renders with preview mode and outline enabled by default, and toggles per-file", async () => {
    const { fm, dispatch } = createMockFm();
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    // Default: the note opens in Read, so the view switch is on Read.
    const code = await screen.findByRole("switch", { name: "Read" });
    expect(code.getAttribute("aria-checked")).toBe("true");

    // Default: Outline is open (Hide outline button visible)
    const outlineBtn = screen.getByRole("button", { name: "Hide outline" });
    expect(outlineBtn).toBeTruthy();
    expect(outlineBtn.getAttribute("aria-pressed")).toBe("true");

    // Pressing it again switches to Code.
    fireEvent.click(code);
    expect(dispatch).toHaveBeenCalledWith({
      type: "set_file_markdown_view",
      path: "/notes.md",
      view: "source",
    });

    // Toggling outline dispatches set_file_markdown_outline_open
    fireEvent.click(outlineBtn);
    expect(dispatch).toHaveBeenCalledWith({
      type: "set_file_markdown_outline_open",
      path: "/notes.md",
      open: false,
    });
  });

  it("renders in-file search button and expands search input on click and Ctrl+F", async () => {
    const { fm, dispatch } = createMockFm();
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    // Search button exists in path bar
    const searchBtn = await screen.findByRole("button", { name: "Find in file (Ctrl+F)" });
    expect(searchBtn).toBeTruthy();

    fireEvent.click(searchBtn);
    const input = await screen.findByPlaceholderText("Find in file…");
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: "Header" } });
    expect(dispatch).toHaveBeenCalledWith({
      type: "set_file_search_query",
      path: "/notes.md",
      query: "Header",
    });

    // Pressing Escape collapses back
    fireEvent.keyDown(input, { key: "Escape" });
    expect(await screen.findByRole("button", { name: "Find in file (Ctrl+F)" })).toBeTruthy();

    // Pressing Ctrl+F opens search again
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(await screen.findByPlaceholderText("Find in file…")).toBeTruthy();
  });

  it("renders outline with active heading and updates selection when clicked", async () => {
    const { fm } = createMockFm({
      getEditorContent: vi.fn((path: string) =>
        path === "/notes.md" ? "# Intro\nText\n## Details\nMore text" : "",
      ),
    });
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    const introBtn = await screen.findByRole("button", { name: "Intro" });
    const detailsBtn = screen.getByRole("button", { name: "Details" });
    expect(introBtn.getAttribute("aria-current")).toBe("location");
    expect(introBtn.className).toContain("border-accent");

    fireEvent.click(detailsBtn);
    expect(detailsBtn.getAttribute("aria-current")).toBe("location");
    expect(detailsBtn.className).toContain("border-accent");
    expect(introBtn.getAttribute("aria-current")).toBeNull();
  });

  it("synchronizes search highlight backdrop scroll with textarea", async () => {
    const { fm } = createMockFm({
      getEditorContent: vi.fn(() => "Line 1\nLine 2 target\nLine 3 target\nLine 4"),
    });
    fm.workspace.fileStates = {
      "/notes.md": { markdownView: "source", markdownOutlineOpen: true, searchQuery: "target" },
    };

    const { container } = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    await waitFor(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    Object.defineProperty(textarea, "scrollTop", { value: 60, writable: true });
    Object.defineProperty(textarea, "clientWidth", { value: 500, configurable: true });
    Object.defineProperty(textarea, "offsetWidth", { value: 515, configurable: true });

    fireEvent.scroll(textarea);

    const mark = container.querySelector("mark");
    expect(mark).toBeTruthy();
    const backdrop = mark?.closest("div[aria-hidden]");
    expect(backdrop).toBeTruthy();
    expect((backdrop as HTMLDivElement).scrollTop).toBe(60);
  });

  describe("wrapped line numbers", () => {
    const BLOCK_PX = EDITOR_BLOCK_LINES * 20;
    const numbers = (container: HTMLElement) =>
      [...container.querySelectorAll("span.tabular-nums")].map((span) => span.textContent);
    const gutterOf = (container: HTMLElement) =>
      container.querySelector("span.tabular-nums")?.closest(".invisible");

    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return [...(this.parentElement?.children ?? [])].indexOf(this) * BLOCK_PX;
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function renderLongFile(lines: readonly string[]) {
      const { fm } = createMockFm({ getEditorContent: vi.fn(() => lines.join("\n")) });
      fm.workspace.fileStates = { "/notes.md": { markdownView: "source", wordWrap: true } };
      return render(
        createElement(I18nProvider, {
          locale: "en",
          children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
        }),
      );
    }

    const longFile = Array.from(
      { length: EDITOR_BLOCK_LINES * 10 },
      (_, line) => `line ${line + 1}`,
    );

    it("numbers the lines near the top of a long file, not all of it", async () => {
      const { container } = renderLongFile(longFile);
      await waitFor(() => expect(numbers(container)).toContain("1"));
      expect(numbers(container)).toHaveLength(EDITOR_BLOCK_LINES);
    });

    it("keeps every line's text in the copy, so it wraps to the same height", async () => {
      const { container } = renderLongFile(longFile);
      await waitFor(() => expect(numbers(container)).toContain("1"));
      const gutter = gutterOf(container);
      expect(gutter?.children).toHaveLength(10);
      expect(gutter?.textContent).toContain(longFile.at(-1));
    });

    it("moves the numbers with the scroll", async () => {
      const { container } = renderLongFile(longFile);
      await waitFor(() => expect(numbers(container)).toContain("1"));
      const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
      Object.defineProperty(textarea, "clientHeight", { value: 400, configurable: true });
      Object.defineProperty(textarea, "scrollTop", { value: 5 * BLOCK_PX, writable: true });

      fireEvent.scroll(textarea);

      await waitFor(() => expect(numbers(container)).not.toContain("1"));
      const firstShown = 4 * EDITOR_BLOCK_LINES + 1;
      const lastShown = 6 * EDITOR_BLOCK_LINES;
      expect(numbers(container)).toContain(String(firstShown));
      expect(numbers(container)).toContain(String(lastShown));
      expect(numbers(container)).not.toContain(String(firstShown - 1));
      expect(numbers(container)).not.toContain(String(lastShown + 1));
    });

    it("gives an empty last line of a far block its row", async () => {
      const lines = [...longFile];
      lines[3 * EDITOR_BLOCK_LINES - 1] = "";
      const { container } = renderLongFile(lines);
      await waitFor(() => expect(numbers(container)).toContain("1"));
      expect(gutterOf(container)?.children[2].textContent?.endsWith("\n​")).toBe(true);
    });
  });

  describe("switching tabs", () => {
    function fmOn(activeTabPath: string, openTabs: string[]) {
      const { fm } = createMockFm({
        getEditorContent: vi.fn((path: string) => (path === "/a.ts" ? "file a" : "file b")),
      });
      fm.workspace.openTabs = openTabs;
      fm.workspace.activeTabPath = activeTabPath;
      return fm;
    }
    const paneOf = (fm: FileManagerApi) =>
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      });
    const shownText = (container: HTMLElement) => container.querySelector("textarea")?.value;

    it("draws the new file after the frame that marks the tab", async () => {
      const { container, rerender } = render(paneOf(fmOn("/a.ts", ["/a.ts", "/b.ts"])));
      await waitFor(() => expect(shownText(container)).toBe("file a"));

      rerender(paneOf(fmOn("/b.ts", ["/a.ts", "/b.ts"])));

      expect(shownText(container)).toBe("file a");
      await waitFor(() => expect(shownText(container)).toBe("file b"));
    });

    it("leaves a closed tab's file at once", async () => {
      const { container, rerender } = render(paneOf(fmOn("/a.ts", ["/a.ts", "/b.ts"])));
      await waitFor(() => expect(shownText(container)).toBe("file a"));

      rerender(paneOf(fmOn("/b.ts", ["/b.ts"])));

      expect(shownText(container)).toBe("file b");
    });
  });

  it("renders WordWrapToggle in Code view and toggles on click and Alt+Z", async () => {
    const { fm, dispatch } = createMockFm({
      getEditorContent: vi.fn(() => "Line 1\nLine 2"),
    });
    fm.workspace.fileStates = {
      "/notes.md": { markdownView: "source", wordWrap: true },
    };

    const { container } = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    await waitFor(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    const wrapBtn = screen.getByRole("button", { name: "Disable word wrap (Alt+Z)" });
    expect(wrapBtn).toBeTruthy();
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(wrapBtn);
    expect(fm.dispatch).toHaveBeenCalledWith({
      type: "set_file_word_wrap",
      path: "/notes.md",
      wrap: false,
    });

    // Ctrl+Alt+Z or Cmd+Alt+Z should NOT toggle word wrap
    dispatch.mockClear();
    fireEvent.keyDown(window, { key: "z", altKey: true, ctrlKey: true });
    expect(dispatch).not.toHaveBeenCalled();

    // Plain Alt+Z toggles word wrap
    fireEvent.keyDown(window, { key: "z", altKey: true });
    expect(fm.dispatch).toHaveBeenLastCalledWith({
      type: "set_file_word_wrap",
      path: "/notes.md",
      wrap: false,
    });
  });

  it("ignores keyboard shortcuts while its file manager is hidden", async () => {
    const { fm, dispatch } = createMockFm({
      getEditorContent: vi.fn(() => "Line 1\nLine 2"),
    });
    fm.workspace.fileStates = { "/notes.md": { markdownView: "source" } };

    const { container } = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: false }),
      }),
    );
    await waitFor(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    fireEvent.keyDown(window, { key: "z", altKey: true });
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(fm.saveFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("applies nowrap classes and wrap=off attribute when wordWrap is false", async () => {
    const { fm } = createMockFm({
      getEditorContent: vi.fn(() => "A very long line without wrapping"),
    });
    fm.workspace.fileStates = {
      "/notes.md": { markdownView: "source", wordWrap: false },
    };

    const { container } = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    await waitFor(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea.getAttribute("wrap")).toBe("off");
    expect(textarea.className).toContain("overflow-x-auto");
    expect(textarea.className).toContain("whitespace-pre");
  });

  it("renders line numbers matching logical lines when wordWrap is enabled", async () => {
    const { fm } = createMockFm({
      getEditorContent: vi.fn(() => "Line 1\n" + "asdf".repeat(50) + "\nLine 3"),
    });
    fm.workspace.fileStates = {
      "/notes.md": { markdownView: "source", wordWrap: true },
    };

    const { container } = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    await waitFor(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    // In wrapped mode, line numbers 1, 2, 3 are rendered for the 3 logical lines
    const lineElements = container.querySelectorAll(".tabular-nums");
    expect(lineElements.length).toBe(3);
    expect(lineElements[0].textContent).toBe("1");
    expect(lineElements[1].textContent).toBe("2");
    expect(lineElements[2].textContent).toBe("3");
  });

  it("renders pre-formatted line numbers when wordWrap is disabled", async () => {
    const { fm } = createMockFm({
      getEditorContent: vi.fn(() => "Line 1\nLine 2\nLine 3"),
    });
    fm.workspace.fileStates = {
      "/notes.md": { markdownView: "source", wordWrap: false },
    };

    const { container } = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    await waitFor(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    const pre = container.querySelector("pre.tabular-nums");
    expect(pre).toBeTruthy();
    expect(pre?.textContent).toBe("1\n2\n3");
  });

  it("maintains a buffer between the opaque gutter background and textarea content so text is never covered", async () => {
    const { fm } = createMockFm({
      getEditorContent: vi.fn(() => "Line 1\nLine 2"),
    });
    fm.workspace.fileStates = {
      "/notes.md": { markdownView: "source", wordWrap: false },
    };

    const { container } = render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
      }),
    );

    await waitFor(() => {
      expect(container.querySelector("textarea")).toBeTruthy();
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const gutterBg = container.querySelector(
      ".bg-surface-container-high[aria-hidden]",
    ) as HTMLDivElement;
    expect(textarea).toBeTruthy();
    expect(gutterBg).toBeTruthy();

    // The textarea's paddingLeft (0.75rem gap) must be strictly greater than gutterBg's width (0.375rem / half-gap)
    expect(textarea.style.paddingLeft).toContain("0.75rem");
    expect(gutterBg.style.width).toContain("0.375rem");
  });
});
