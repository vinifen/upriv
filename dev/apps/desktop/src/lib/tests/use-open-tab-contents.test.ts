/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  FileNotTextError,
  FilePreviewTooLargeError,
  RpcError,
  TAB_CONTENT_CACHE_CHARS,
  type VaultFileContent,
  type VaultWorkspaceState,
} from "@upriv/shared";
import { useOpenTabContents } from "@upriv/shared/react";

const NO_IMPORTS: ReadonlySet<string> = new Set();

function workspaceWith(patch: Partial<VaultWorkspaceState>): VaultWorkspaceState {
  return { ...createDefaultWorkspaceState(), ...patch };
}

function fsReading(read: (path: string) => Promise<VaultFileContent | null>, ramFree = true) {
  const getFileContent = vi.fn((_vaultId: string, path: string) => read(path));
  const previewFits = vi.fn(async () => ({ fits: ramFree, size: 0, stamp: "sha256:mock" }));
  return {
    getFileContent,
    previewFits,
    isFileViewable: () => true,
    readsByRange: (_vaultId: string, path: string) => /\.(pdf|mp4|mp3)$/.test(path),
  };
}

function renderContents(
  fs: ReturnType<typeof fsReading>,
  workspace: VaultWorkspaceState,
  onReadFailed = vi.fn(),
) {
  const view = renderHook(
    (props: { workspace: VaultWorkspaceState; imports: ReadonlySet<string> }) =>
      useOpenTabContents({
        fs,
        vaultId: "notes",
        workspace: props.workspace,
        unresolvedImportPaths: props.imports,
        onReadFailed,
      }),
    { initialProps: { workspace, imports: NO_IMPORTS } },
  );
  return { ...view, onReadFailed };
}

const text = (content: string): VaultFileContent => ({ language: "text", content });

describe("useOpenTabContents", () => {
  it("releases cached text and ignores late reads after the vault unmounts", async () => {
    let finish!: (value: VaultFileContent) => void;
    const late = new Promise<VaultFileContent>((resolve) => {
      finish = resolve;
    });
    const fs = fsReading((path) => (path === "/a.md" ? Promise.resolve(text("draft")) : late));
    const open = { openTabs: ["/a.md", "/b.md"] };
    const view = renderContents(fs, workspaceWith({ ...open, activeTabPath: "/a.md" }));
    const { reload } = view.result.current;
    await waitFor(() => expect(view.result.current.contents["/a.md"]?.state).toBe("loaded"));
    view.rerender({
      workspace: workspaceWith({ ...open, activeTabPath: "/b.md" }),
      imports: NO_IMPORTS,
    });
    await waitFor(() => expect(fs.getFileContent).toHaveBeenCalledTimes(2));
    view.unmount();
    await act(async () => {
      finish(text("late"));
      await reload();
    });
    expect(view.result.current.contents["/b.md"]).toBeUndefined();
    expect(fs.getFileContent).toHaveBeenCalledTimes(2);
  });

  it("reads the tab on screen, and a tab shown before is not read again", async () => {
    const fs = fsReading(async (path) => text(`text of ${path}`));
    const open = { openTabs: ["/a.md", "/b.md", "/c.md"] };
    const { result, rerender } = renderContents(
      fs,
      workspaceWith({ ...open, activeTabPath: "/c.md" }),
    );
    await waitFor(() => expect(result.current.contents["/c.md"]?.state).toBe("loaded"));
    expect(fs.getFileContent.mock.calls.map((call) => call[1])).toEqual(["/c.md"]);

    rerender({
      workspace: workspaceWith({ ...open, activeTabPath: "/a.md" }),
      imports: NO_IMPORTS,
    });
    await waitFor(() => expect(result.current.contents["/a.md"]?.state).toBe("loaded"));
    rerender({
      workspace: workspaceWith({ ...open, activeTabPath: "/c.md" }),
      imports: NO_IMPORTS,
    });
    expect(fs.getFileContent.mock.calls.map((call) => call[1])).toEqual(["/c.md", "/a.md"]);
  });

  it("reads the tab again after the tree changes and keeps the old text until then", async () => {
    let next = "one";
    let release: () => void = () => undefined;
    const fs = fsReading(
      (path) =>
        new Promise((resolve) => {
          const content = next;
          release = () => resolve(text(`${path}:${content}`));
        }),
    );
    const base = { openTabs: ["/a.md"], activeTabPath: "/a.md" };
    const { result, rerender } = renderContents(fs, workspaceWith(base));
    await act(async () => undefined);
    await act(async () => release());
    expect(result.current.contents["/a.md"]).toMatchObject({ text: "/a.md:one" });

    next = "two";
    rerender({ workspace: workspaceWith({ ...base, treeRevision: 1 }), imports: NO_IMPORTS });
    expect(result.current.contents["/a.md"]).toMatchObject({ text: "/a.md:one" });
    await act(async () => release());
    expect(result.current.contents["/a.md"]).toMatchObject({ text: "/a.md:two", revision: 1 });
  });

  it("drops a read that lands after its tab was left when it does not fit", async () => {
    const releases = new Map<string, () => void>();
    const fs = fsReading(
      (path) =>
        new Promise((resolve) => {
          const content = path === "/big.md" ? "x".repeat(TAB_CONTENT_CACHE_CHARS + 1) : path;
          releases.set(path, () => resolve(text(content)));
        }),
    );
    const open = { openTabs: ["/big.md", "/small.md"] };
    const { result, rerender } = renderContents(
      fs,
      workspaceWith({ ...open, activeTabPath: "/big.md" }),
    );
    rerender({
      workspace: workspaceWith({ ...open, activeTabPath: "/small.md" }),
      imports: NO_IMPORTS,
    });
    await act(async () => undefined);
    await act(async () => releases.get("/small.md")?.());
    await act(async () => releases.get("/big.md")?.());

    expect(result.current.contents["/small.md"]?.state).toBe("loaded");
    expect(result.current.contents["/big.md"]).toBeUndefined();
  });

  it("drops the text of a tab that closed", async () => {
    const fs = fsReading(async (path) => text(path));
    const { result, rerender } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/a.md", "/b.md"], activeTabPath: "/a.md" }),
    );
    await waitFor(() => expect(result.current.contents["/a.md"]).toBeDefined());
    rerender({
      workspace: workspaceWith({ openTabs: ["/b.md"], activeTabPath: "/b.md" }),
      imports: NO_IMPORTS,
    });
    await waitFor(() => expect(result.current.contents["/b.md"]).toBeDefined());
    expect(result.current.contents["/a.md"]).toBeUndefined();
  });

  it("marks a tab it cannot read and says so once", async () => {
    const fs = fsReading(async () => {
      throw new Error("read failed");
    });
    const { result, onReadFailed } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/a.md"], activeTabPath: "/a.md" }),
    );
    await waitFor(() => expect(result.current.contents["/a.md"]?.state).toBe("failed"));
    expect(onReadFailed).toHaveBeenCalledTimes(1);
    expect(onReadFailed).toHaveBeenCalledWith("/a.md", null);
  });

  it("keeps the problem core found on a tab whose data is missing or damaged", async () => {
    const fs = fsReading(async () => {
      throw new RpcError("vault_file_unreadable", "unreadable", { problem: "missing" });
    });
    const { result, onReadFailed } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/a.md"], activeTabPath: "/a.md" }),
    );
    await waitFor(() =>
      expect(result.current.contents["/a.md"]).toMatchObject({
        state: "failed",
        problem: "missing",
      }),
    );
    expect(onReadFailed).toHaveBeenCalledWith("/a.md", "missing");
  });

  it("does not read a file past the preview cap again after the tree changes", async () => {
    const fs = fsReading(async () => {
      throw new FilePreviewTooLargeError();
    });
    const base = { openTabs: ["/big.txt"], activeTabPath: "/big.txt" };
    const { result, rerender } = renderContents(fs, workspaceWith(base));
    await waitFor(() => expect(result.current.contents["/big.txt"]?.state).toBe("too_large"));
    rerender({ workspace: workspaceWith({ ...base, treeRevision: 3 }), imports: NO_IMPORTS });
    await act(async () => undefined);
    expect(fs.getFileContent).toHaveBeenCalledTimes(1);
  });

  it("does not read a file free RAM cannot hold", async () => {
    const fs = fsReading(async (path) => text(path), false);
    const workspace = workspaceWith({ openTabs: ["/big.md"], activeTabPath: "/big.md" });
    const { result } = renderHook(() =>
      useOpenTabContents({
        fs,
        vaultId: "notes",
        workspace,
        unresolvedImportPaths: NO_IMPORTS,
        onReadFailed: () => undefined,
      }),
    );
    await waitFor(() => expect(result.current.contents["/big.md"]?.state).toBe("too_large"));
    expect(fs.getFileContent).not.toHaveBeenCalled();
  });

  it("keeps reading a tab already on screen when RAM runs short", async () => {
    const fs = fsReading(async (path) => text(path));
    const open = workspaceWith({ openTabs: ["/a.md"], activeTabPath: "/a.md", treeRevision: 1 });
    const { result, rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useOpenTabContents({
          fs,
          vaultId: "notes",
          workspace: props.workspace,
          unresolvedImportPaths: NO_IMPORTS,
          onReadFailed: () => undefined,
        }),
      { initialProps: { workspace: open } },
    );
    await waitFor(() => expect(result.current.contents["/a.md"]?.state).toBe("loaded"));

    fs.previewFits.mockResolvedValue({ fits: false, size: 0, stamp: "" });
    rerender({ workspace: { ...open, treeRevision: 2 } });
    await waitFor(() => expect(fs.getFileContent).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.contents["/a.md"]?.revision).toBe(2));
    expect(result.current.contents["/a.md"]?.state).toBe("loaded");
    expect(fs.previewFits).toHaveBeenCalledTimes(1);
  });

  it("reads an imported tab once its file lands", async () => {
    const fs = fsReading(async (path) => text(path));
    const workspace = workspaceWith({ openTabs: ["/new.md"], activeTabPath: "/new.md" });
    const { result, rerender } = renderHook(
      (props: { imports: ReadonlySet<string> }) =>
        useOpenTabContents({
          fs,
          vaultId: "notes",
          workspace,
          unresolvedImportPaths: props.imports,
          onReadFailed: () => undefined,
        }),
      { initialProps: { imports: new Set(["/new.md"]) as ReadonlySet<string> } },
    );
    await act(async () => undefined);
    expect(fs.getFileContent).not.toHaveBeenCalled();

    rerender({ imports: NO_IMPORTS });
    await waitFor(() => expect(result.current.contents["/new.md"]?.state).toBe("loaded"));
  });

  it("gives the editor lines that end as it types them, and says when a file is no text", async () => {
    const fs = fsReading(async (path) => {
      if (path === "/old.txt") throw new FileNotTextError();
      return text("a\r\nb\rc\n");
    });
    const open = { openTabs: ["/a.txt", "/old.txt"] };
    const { result, rerender } = renderContents(
      fs,
      workspaceWith({ ...open, activeTabPath: "/a.txt" }),
    );
    await waitFor(() =>
      expect(result.current.contents["/a.txt"]).toMatchObject({ text: "a\nb\nc\n" }),
    );
    rerender({
      workspace: workspaceWith({ ...open, activeTabPath: "/old.txt" }),
      imports: NO_IMPORTS,
    });
    await waitFor(() => expect(result.current.contents["/old.txt"]?.state).toBe("not_text"));
  });

  it("keeps the text a save wrote", async () => {
    const fs = fsReading(async () => text("disk"));
    const { result } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/a.md"], activeTabPath: "/a.md" }),
    );
    await waitFor(() => expect(result.current.contents["/a.md"]?.state).toBe("loaded"));
    act(() => result.current.storeSavedText("/a.md", "saved"));
    expect(result.current.contents["/a.md"]).toMatchObject({ state: "loaded", text: "saved" });
  });

  it("keeps a PDF's size and stamp, never its bytes, and asks again as the tree changes", async () => {
    const fs = fsReading(async (path) => text(path));
    fs.previewFits.mockResolvedValue({ fits: true, size: 2048, stamp: "sha256:a" });
    const open = workspaceWith({ openTabs: ["/book.pdf"], activeTabPath: "/book.pdf" });
    const { result, rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useOpenTabContents({
          fs,
          vaultId: "notes",
          workspace: props.workspace,
          unresolvedImportPaths: NO_IMPORTS,
          onReadFailed: () => undefined,
        }),
      { initialProps: { workspace: open } },
    );
    await waitFor(() =>
      expect(result.current.contents["/book.pdf"]).toEqual({
        state: "ranged",
        size: 2048,
        stamp: "sha256:a",
        revision: 0,
      }),
    );
    expect(fs.getFileContent).not.toHaveBeenCalled();

    // Low RAM does not take a PDF on screen away; a new stamp reaches the viewer.
    fs.previewFits.mockResolvedValue({ fits: false, size: 4096, stamp: "sha256:b" });
    rerender({ workspace: { ...open, treeRevision: 2 } });
    await waitFor(() =>
      expect(result.current.contents["/book.pdf"]).toMatchObject({
        state: "ranged",
        stamp: "sha256:b",
      }),
    );
    expect(fs.getFileContent).not.toHaveBeenCalled();
  });

  it("keeps a video's or a song's size and stamp, never its bytes", async () => {
    const fs = fsReading(async (path) => text(path));
    fs.previewFits.mockResolvedValue({ fits: true, size: 9_000_000_000, stamp: "sha256:v" });
    const { result } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/trip.mp4", "/song.mp3"], activeTabPath: "/trip.mp4" }),
    );
    await waitFor(() =>
      expect(result.current.contents["/trip.mp4"]).toEqual({
        state: "ranged",
        size: 9_000_000_000,
        stamp: "sha256:v",
        revision: 0,
      }),
    );
    expect(fs.getFileContent).not.toHaveBeenCalled();
  });

  it("reads a video core finds no stamp for as a failed read", async () => {
    const fs = fsReading(async (path) => text(path));
    fs.previewFits.mockResolvedValue({ fits: false, size: 0, stamp: "" });
    const { result } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/gone.mp4"], activeTabPath: "/gone.mp4" }),
    );
    await waitFor(() => expect(result.current.contents["/gone.mp4"]?.state).toBe("failed"));
  });

  it("does not open a PDF that free RAM cannot hold", async () => {
    const fs = fsReading(async (path) => text(path), false);
    const { result } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/big.pdf"], activeTabPath: "/big.pdf" }),
    );
    await waitFor(() => expect(result.current.contents["/big.pdf"]?.state).toBe("too_large"));
  });

  it("re-reads the active tab and invalidates cached background tabs on explicit reload", async () => {
    const files: Record<string, string> = {
      "/a.md": "a-before",
      "/b.md": "b-before",
    };
    const fs = fsReading(async (path) => text(files[path] ?? ""));
    const { result, rerender } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/a.md", "/b.md"], activeTabPath: "/a.md", treeRevision: 4 }),
    );
    await waitFor(() =>
      expect(result.current.contents["/a.md"]).toMatchObject({
        state: "loaded",
        text: "a-before",
      }),
    );

    // Switch to /b.md so both /a.md (cached background) and /b.md (active) are loaded.
    rerender({
      workspace: workspaceWith({
        openTabs: ["/a.md", "/b.md"],
        activeTabPath: "/b.md",
        treeRevision: 4,
      }),
      imports: NO_IMPORTS,
    });
    await waitFor(() =>
      expect(result.current.contents["/b.md"]).toMatchObject({
        state: "loaded",
        text: "b-before",
      }),
    );

    // Both files change externally without bumping treeRevision yet.
    files["/a.md"] = "a-after";
    files["/b.md"] = "b-after";

    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.contents["/b.md"]).toMatchObject({
      state: "loaded",
      text: "b-after",
    });
    // Background tab was evicted from cache rather than eagerly read.
    expect(result.current.contents["/a.md"]).toBeUndefined();

    // Switching back to /a.md now fetches fresh content from core.
    rerender({
      workspace: workspaceWith({
        openTabs: ["/a.md", "/b.md"],
        activeTabPath: "/a.md",
        treeRevision: 4,
      }),
      imports: NO_IMPORTS,
    });
    await waitFor(() =>
      expect(result.current.contents["/a.md"]).toMatchObject({
        state: "loaded",
        text: "a-after",
      }),
    );
  });

  it("marks missing text and PDF files as failed instead of blank or zero-byte previews", async () => {
    const fs = fsReading(async () => null);
    fs.previewFits.mockResolvedValue({ fits: true, size: 0, stamp: "" });
    const { result, onReadFailed } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/gone.md"], activeTabPath: "/gone.md" }),
    );
    await waitFor(() => expect(result.current.contents["/gone.md"]?.state).toBe("failed"));
    expect(onReadFailed).toHaveBeenCalledWith("/gone.md", null);

    const pdfFs = fsReading(async () => null);
    pdfFs.previewFits.mockResolvedValue({ fits: true, size: 0, stamp: "" });
    const pdfView = renderContents(
      pdfFs,
      workspaceWith({ openTabs: ["/gone.pdf"], activeTabPath: "/gone.pdf" }),
    );
    await waitFor(() => expect(pdfView.result.current.contents["/gone.pdf"]?.state).toBe("failed"));
    expect(pdfView.onReadFailed).toHaveBeenCalledWith("/gone.pdf", null);
  });

  it("skips pruned paths during reload without re-reading or reporting errors", async () => {
    const fs = fsReading(async (path) => text(`body:${path}`));
    const { result, onReadFailed } = renderContents(
      fs,
      workspaceWith({ openTabs: ["/a.md"], activeTabPath: "/a.md" }),
    );
    await waitFor(() => expect(result.current.contents["/a.md"]?.state).toBe("loaded"));
    fs.getFileContent.mockClear();

    await act(async () => {
      await result.current.reload(new Set(["/a.md"]));
    });
    expect(fs.getFileContent).not.toHaveBeenCalled();
    expect(onReadFailed).not.toHaveBeenCalled();
  });
});
