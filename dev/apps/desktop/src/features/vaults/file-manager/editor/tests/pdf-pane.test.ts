/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultWorkspaceState } from "@upriv/shared";
import type { PdfViewer, PdfViewerOptions } from "@upriv/shared/pdf-viewer";
import { I18nProvider } from "@/i18n";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileEditorPane } from "../FileEditorPane";
import { PdfControls } from "../pdf/PdfControls";

const viewers: {
  options: PdfViewerOptions;
  viewer: { [K in keyof PdfViewer]: ReturnType<typeof vi.fn> };
}[] = [];

vi.mock("@upriv/shared/pdf-viewer", () => ({
  createPdfViewer: (options: PdfViewerOptions) => {
    const viewer = {
      goToPage: vi.fn(),
      setZoom: vi.fn(),
      submitPassword: vi.fn(),
      destroy: vi.fn(),
    };
    viewers.push({ options, viewer });
    return viewer;
  },
}));

afterEach(() => {
  cleanup();
  viewers.length = 0;
});

function renderPdfTab(overrides: Partial<FileManagerApi> = {}) {
  const workspace = createDefaultWorkspaceState();
  workspace.openTabs = ["/docs/book.pdf"];
  workspace.activeTabPath = "/docs/book.pdf";
  workspace.fileStates = { "/docs/book.pdf": { pdfPage: 4, pdfZoom: 1.5 } };
  const fm = {
    workspace,
    dispatch: vi.fn(),
    saveFile: vi.fn(),
    getEditorContent: vi.fn(() => ""),
    fileLoadError: vi.fn(() => null),
    fileProblem: vi.fn(() => null),
    isFileContentReady: vi.fn(() => true),
    isFileEditable: vi.fn(() => false),
    isFileViewable: vi.fn(() => true),
    isFileImage: vi.fn(() => false),
    rangedFile: vi.fn(() => ({ size: 2048, stamp: "sha256:a" })),
    readPdfRange: vi.fn(async () => new Uint8Array([1, 2])),
    pdfReadFailed: vi.fn(),
    isImportPending: vi.fn(() => false),
    isImportProcessing: vi.fn(() => false),
    editorImportStartedAt: null,
    stopImports: vi.fn(),
    showToast: vi.fn(),
    folderPresence: null,
    osFolderAvailable: false,
    ...overrides,
  } as unknown as FileManagerApi;
  const view = render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(FileEditorPane, { fm, vaultName: "Personal", active: true }),
    }),
  );
  return { fm, ...view };
}

async function openedViewer() {
  await waitFor(() => expect(viewers).toHaveLength(1));
  return viewers[0];
}

describe("PDF tab", () => {
  it("opens the viewer at the tab's page and zoom, reading by range from the vault", async () => {
    const { fm } = renderPdfTab();
    const { options } = await openedViewer();
    expect(options).toMatchObject({ size: 2048, page: 4, zoom: 1.5 });
    await expect(options.readRange(1024, 2)).resolves.toEqual(new Uint8Array([1, 2]));
    expect(fm.readPdfRange).toHaveBeenCalledWith("/docs/book.pdf", 1024, 2);
    expect(screen.getByRole("region", { name: "PDF book.pdf" })).toBeTruthy();
    expect(screen.queryAllByLabelText(/Find in file/)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /word wrap/ })).toBeNull();
  });

  it("shows page and zoom in the path bar and moves the viewer from it", async () => {
    renderPdfTab();
    const { options, viewer } = await openedViewer();
    act(() => {
      options.onDocument(9);
      options.onZoom(1.5, 1.5);
    });
    expect(screen.getByText("of 9")).toBeTruthy();
    expect(screen.getByText("150%")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(viewer.setZoom).toHaveBeenLastCalledWith(1.75);
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(viewer.setZoom).toHaveBeenLastCalledWith(1.25);
    fireEvent.click(screen.getByRole("button", { name: "Fit width" }));
    expect(viewer.setZoom).toHaveBeenLastCalledWith("fit");

    const input = screen.getByRole("textbox", { name: "Page" });
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(viewer.goToPage).toHaveBeenLastCalledWith(7);
    fireEvent.change(input, { target: { value: "99" } });
    fireEvent.blur(input);
    expect(viewer.goToPage).toHaveBeenLastCalledWith(9);
  });

  it("keeps the page and zoom the viewer shows in the tab's state", async () => {
    const { fm } = renderPdfTab();
    const { options } = await openedViewer();
    act(() => {
      options.onPage(5);
      options.onZoom("fit", 0.9);
    });
    expect(fm.dispatch).toHaveBeenCalledWith({
      type: "set_file_pdf_page",
      path: "/docs/book.pdf",
      page: 5,
    });
    expect(fm.dispatch).toHaveBeenCalledWith({
      type: "set_file_pdf_zoom",
      path: "/docs/book.pdf",
      zoom: "fit",
    });
  });

  it("asks the PDF's own password, says when it is wrong, and hands it only to the viewer", async () => {
    renderPdfTab();
    const { options, viewer } = await openedViewer();
    act(() => options.onPassword(false));
    const field = await screen.findByLabelText("PDF password");
    fireEvent.change(field, { target: { value: "s3cret" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(viewer.submitPassword).toHaveBeenCalledWith("s3cret");
    expect(screen.queryByLabelText("PDF password")).toBeNull();

    act(() => options.onPassword(true));
    expect(await screen.findByText("That password does not open this PDF.")).toBeTruthy();
    expect((screen.getByLabelText("PDF password") as HTMLInputElement).value).toBe("");
  });

  it("says a PDF it cannot read cannot be shown, and lets the document go", async () => {
    renderPdfTab();
    const { options, viewer } = await openedViewer();
    act(() => options.onFailed({ kind: "invalid" }));
    expect(await screen.findByText(/is damaged or is not a PDF/)).toBeTruthy();
    expect(viewer.destroy).toHaveBeenCalled();
  });

  it("reports a failed read as the tab's failed read", async () => {
    const { fm } = renderPdfTab();
    const { options } = await openedViewer();
    const error = new Error("vault_file_unreadable");
    act(() => options.onFailed({ kind: "read", error }));
    expect(fm.pdfReadFailed).toHaveBeenCalledWith("/docs/book.pdf", error);
    expect(await screen.findByText("Could not read “book.pdf” from the vault.")).toBeTruthy();
  });

  it("lets the document go when the tab leaves", async () => {
    const { unmount } = renderPdfTab();
    const { viewer } = await openedViewer();
    unmount();
    expect(viewer.destroy).toHaveBeenCalled();
  });
});

describe("PDF Fit width", () => {
  it("turns on, and a second press goes back to the zoom it had", async () => {
    const onZoom = vi.fn();
    const controls = (zoom: "fit" | number) =>
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(PdfControls, {
          page: 1,
          pages: 3,
          zoom,
          scale: zoom === "fit" ? 0.9 : zoom,
          onGoToPage: vi.fn(),
          onZoom,
        }),
      });
    const { rerender } = render(controls(1.5));
    fireEvent.click(await screen.findByRole("button", { name: "Fit width" }));
    expect(onZoom).toHaveBeenLastCalledWith("fit");
    rerender(controls("fit"));
    fireEvent.click(screen.getByRole("button", { name: "Fit width" }));
    expect(onZoom).toHaveBeenLastCalledWith(1.5);
  });
});
