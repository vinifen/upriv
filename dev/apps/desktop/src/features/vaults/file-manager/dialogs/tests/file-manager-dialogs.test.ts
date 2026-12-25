/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPERATION_LIMIT_MS, type ImportBlockedReport, type UnclaimedSummary } from "@upriv/shared";
import type { VaultUnclaimed } from "@upriv/shared/react";
import { I18nProvider } from "@/i18n";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileManagerDialogs } from "../FileManagerDialogs";

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
});

afterEach(cleanup);

function unclaimedWith(summary: UnclaimedSummary | null, open = false): VaultUnclaimed {
  return {
    summary,
    open,
    show: vi.fn(),
    working: new Set(),
    putBack: vi.fn(async (names: string[]) => names.map((name) => `/${name}.txt`)),
    remove: vi.fn(async () => true),
  };
}

const NO_UNCLAIMED = unclaimedWith(null);

function importBlockedWith(report: ImportBlockedReport | null): FileManagerApi["importBlocked"] {
  return { report, onProceed: vi.fn(), onClose: vi.fn() };
}

const NO_IMPORT_REPORT = importBlockedWith(null);

function changedFileAt(path: string | null): FileManagerApi["changedFile"] {
  return { path, answer: vi.fn() };
}

const NO_CHANGED_FILE = changedFileAt(null);

function renderDeletePrompt(
  deleteTargets = [{ path: "/note.md", name: "note.md", isFolder: false }],
) {
  const fm = {
    overwrite: "none",
    workspace: {
      deleteTargets,
      unsavedPrompt: null,
    },
    unclaimed: NO_UNCLAIMED,
    importBlocked: NO_IMPORT_REPORT,
    changedFile: NO_CHANGED_FILE,
    dispatch: vi.fn(),
    confirmDelete: vi.fn(),
    stopAskingBeforeDelete: vi.fn(),
    toast: null,
    dismissToast: vi.fn(),
  } as unknown as FileManagerApi;
  render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(FileManagerDialogs, { fm }),
    }),
  );
  return fm;
}

function renderUnsavedPrompt(unsavedSaving: boolean) {
  const fm = {
    workspace: {
      deleteTargets: [],
      unsavedPrompt: { type: "close_tab", path: "/note.md" },
    },
    unclaimed: NO_UNCLAIMED,
    importBlocked: NO_IMPORT_REPORT,
    changedFile: NO_CHANGED_FILE,
    unsavedSaving,
    abandonUnsavedSave: vi.fn(),
    dispatch: vi.fn(),
    confirmUnsaved: vi.fn(),
    confirmSaveUnsaved: vi.fn(),
    toast: null,
    dismissToast: vi.fn(),
  } as unknown as FileManagerApi;
  render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(FileManagerDialogs, { fm }),
    }),
  );
  return fm;
}

describe("FileManagerDialogs unsaved prompt", () => {
  it("offers its three answers before a save starts", async () => {
    const fm = renderUnsavedPrompt(false);
    fireEvent.click(await screen.findByRole("button", { name: "Save & close" }));
    expect(fm.confirmSaveUnsaved).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fm.dispatch).toHaveBeenCalledWith({ type: "set_unsaved_prompt", prompt: null });
  });

  it("turns every answer off while the save runs", async () => {
    const fm = renderUnsavedPrompt(true);
    const save = await screen.findByRole<HTMLButtonElement>("button", { name: "Save & close" });
    const cancel = screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" });
    const discard = screen.getByRole<HTMLButtonElement>("button", { name: "Discard changes" });
    expect([save.disabled, cancel.disabled, discard.disabled]).toEqual([true, true, true]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(fm.dispatch).not.toHaveBeenCalled();
  });

  it("gives up on a save past the operation limit", async () => {
    vi.useFakeTimers();
    try {
      const fm = renderUnsavedPrompt(true);
      // The translations load first, and the dialogs and their clock start after that.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OPERATION_LIMIT_MS + 1_000);
      });
      expect(fm.abandonUnsavedSave).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("FileManagerDialogs delete prompt", () => {
  it("deletes and keeps asking when Don't ask again is left off", async () => {
    const fm = renderDeletePrompt();
    expect(
      await screen.findByText(
        "Deleted the way this vault's Overwriting setting says: Don't overwrite.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(fm.confirmDelete).toHaveBeenCalledTimes(1);
    expect(fm.stopAskingBeforeDelete).not.toHaveBeenCalled();
  });

  it("saves Don't ask again in the vault settings when checked", async () => {
    const fm = renderDeletePrompt();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Don't ask again" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(fm.confirmDelete).toHaveBeenCalledTimes(1);
    expect(fm.stopAskingBeforeDelete).toHaveBeenCalledTimes(1);
  });

  it("names a group's first ten items in one sentence, then counts the rest", async () => {
    const targets = Array.from({ length: 12 }, (_, i) => ({
      path: `/f${i}.md`,
      name: `f${i}.md`,
      isFolder: i === 0,
    }));
    renderDeletePrompt(targets);
    const sentence = await screen.findByText(/These 12 items/);
    expect(sentence.textContent).toContain("f0.md, f1.md");
    expect(sentence.textContent).toContain("f9.md, and 2 more");
    expect(sentence.textContent).not.toContain("f10.md");
  });
});

describe("FileManagerDialogs changed file window", () => {
  it("names the file another app wrote and offers each version", async () => {
    const changedFile = changedFileAt("/docs/note.md");
    const fm = {
      workspace: { deleteTargets: [], unsavedPrompt: null },
      unclaimed: NO_UNCLAIMED,
      importBlocked: NO_IMPORT_REPORT,
      changedFile,
      dispatch: vi.fn(),
      toast: null,
      dismissToast: vi.fn(),
    } as unknown as FileManagerApi;
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileManagerDialogs, { fm }),
      }),
    );
    expect(await screen.findByText(/“note\.md” after you started editing/)).toBeTruthy();
    for (const [name, answer] of [
      ["Use the file", "use_file"],
      ["Save my text", "save_draft"],
      ["Cancel", "cancel"],
    ]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(changedFile.answer).toHaveBeenLastCalledWith(answer);
    }
  });
});

describe("FileManagerDialogs import window", () => {
  function renderImportBlocked(report: ImportBlockedReport, promptsOpen = true) {
    const importBlocked = importBlockedWith(report);
    const fm = {
      workspace: { deleteTargets: [], unsavedPrompt: null },
      unclaimed: NO_UNCLAIMED,
      importBlocked,
      changedFile: NO_CHANGED_FILE,
      dispatch: vi.fn(),
      toast: null,
      dismissToast: vi.fn(),
    } as unknown as FileManagerApi;
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileManagerDialogs, { fm, promptsOpen }),
      }),
    );
    return importBlocked;
  }

  const REFUSED: ImportBlockedReport = {
    vaultName: "Work",
    blocked: { count: 1, items: [{ path: "Photos/db", reason: "permission" }], whole: false },
    stage: "refused",
  };

  it("asks about a drop it cannot take whole, before anything is copied", async () => {
    const importBlocked = renderImportBlocked(REFUSED);
    expect(await screen.findByText("Photos/db")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Import without them" }));
    expect(importBlocked.onProceed).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(importBlocked.onClose).toHaveBeenCalledOnce();
  });

  it("shows nothing while the file manager's prompts are hidden", async () => {
    renderImportBlocked(REFUSED, false);
    await act(async () => undefined);
    expect(screen.queryByText("Photos/db")).toBeNull();
  });
});

describe("FileManagerDialogs unclaimed data", () => {
  function renderUnclaimed() {
    const unclaimed = unclaimedWith(
      {
        files: [
          {
            name: "report",
            size: 300,
            foundAt: 1,
            file: { path: "/docs/report.txt", size: 6, modifiedAt: 5, currentModifiedAt: 2 },
          },
        ],
        pieces: [{ name: "piece", size: 2048, foundAt: 1, file: null }],
        pieceBytes: 2048,
      },
      true,
    );
    const fm = {
      overwrite: "all",
      workspace: { deleteTargets: [], unsavedPrompt: null },
      unclaimed,
      importBlocked: NO_IMPORT_REPORT,
      changedFile: NO_CHANGED_FILE,
      dispatch: vi.fn(),
      showToast: vi.fn(),
      toast: null,
      dismissToast: vi.fn(),
    } as unknown as FileManagerApi;
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileManagerDialogs, { fm }),
      }),
    );
    return { fm, unclaimed };
  }

  it("lists each file with how it compares, and the pieces by size", async () => {
    renderUnclaimed();
    expect(await screen.findByText("report.txt")).toBeTruthy();
    expect(screen.getByText("/docs")).toBeTruthy();
    expect(screen.getByText(/Newer than the file in the vault/)).toBeTruthy();
    expect(screen.getByText(/1 piece\(s\), 2\.0 kB/)).toBeTruthy();
  });

  it("puts a file back and says where it is", async () => {
    const { fm, unclaimed } = renderUnclaimed();
    fireEvent.click(await screen.findByRole("button", { name: "Put back" }));
    await act(async () => undefined);
    expect(unclaimed.putBack).toHaveBeenCalledWith(["report"]);
    expect(fm.showToast).toHaveBeenCalledWith("Put back as /report.txt.");
  });

  /** The question's own Delete: the last one, below the list. */
  const confirmDelete = () => screen.getAllByRole("button", { name: "Delete" }).at(-1)!;

  it("deletes a file or the pieces only from the question below the list", async () => {
    const { unclaimed } = renderUnclaimed();
    // A double click on the row's Delete only asks.
    const [rowDelete] = await screen.findAllByRole("button", { name: "Delete" });
    fireEvent.click(rowDelete);
    fireEvent.click(rowDelete);
    expect(unclaimed.remove).not.toHaveBeenCalled();
    expect(screen.getByText("Delete “report.txt” for good?")).toBeTruthy();
    expect(
      screen.getByText(
        "Deleted the way this vault's Overwriting setting says: Overwrite everything.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Delete “report.txt” for good?")).toBeNull();

    fireEvent.click(rowDelete);
    fireEvent.click(confirmDelete());
    expect(unclaimed.remove).toHaveBeenCalledWith(["report"]);

    fireEvent.click(screen.getByRole("button", { name: "Delete pieces" }));
    expect(screen.getByText("Delete 1 piece(s), 2.0 kB, for good?")).toBeTruthy();
    expect(unclaimed.remove).toHaveBeenCalledTimes(1);
    fireEvent.click(confirmDelete());
    expect(unclaimed.remove).toHaveBeenLastCalledWith(["piece"]);
  });

  it("puts back or deletes every chosen item at once", async () => {
    const { fm, unclaimed } = renderUnclaimed();
    const selectAll = await screen.findByLabelText("Select all");
    fireEvent.click(selectAll);
    expect(screen.getByText("2 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    expect(screen.getByText("Delete 2 item(s), 2.3 kB, for good?")).toBeTruthy();
    expect(unclaimed.remove).not.toHaveBeenCalled();
    fireEvent.click(confirmDelete());
    expect(unclaimed.remove).toHaveBeenCalledWith(["report", "piece"]);
    await act(async () => undefined);

    // A piece cannot go back: Put back takes the file only.
    fireEvent.click(screen.getByLabelText("Select all"));
    fireEvent.click(screen.getByRole("button", { name: "Put back selected" }));
    await act(async () => undefined);
    expect(unclaimed.putBack).toHaveBeenCalledWith(["report"]);
    expect(fm.showToast).toHaveBeenCalledWith("Put back as /report.txt.");
  });
});

it("lists every warning and identifies both domains in the link dialog", async () => {
  const fm = {
    workspace: { deleteTargets: [], unsavedPrompt: null },
    unclaimed: NO_UNCLAIMED,
    importBlocked: NO_IMPORT_REPORT,
    changedFile: NO_CHANGED_FILE,
    links: {
      url: "http://example.com/document",
      warnings: [
        { reason: "mismatch", params: { displayed: "example.org", host: "example.com" } },
        { reason: "http" },
      ],
      skip: false,
      cancel: vi.fn(),
      confirm: vi.fn(),
    },
  } as unknown as FileManagerApi;
  render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(FileManagerDialogs, { fm }),
    }),
  );
  const items = await screen.findAllByRole("listitem");
  expect(items.map((item) => item.textContent)).toEqual([
    "The text shows example.org, but the link goes to example.com.",
    "The link uses HTTP, which does not encrypt the connection.",
  ]);
});
