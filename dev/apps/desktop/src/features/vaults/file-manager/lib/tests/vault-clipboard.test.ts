/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcError } from "@upriv/shared";
import { copyFromVault, useVaultClipboardEvents } from "../vaultClipboard";

const marked = vi.fn<(vaultId: string, text: string) => Promise<void>>();
const fs = { copyText: marked };
const writeText = vi.fn<(text: string) => Promise<void>>();
const execCommand = vi.fn(() => true);

beforeEach(() => {
  marked.mockReset().mockResolvedValue(undefined);
  writeText.mockReset().mockResolvedValue(undefined);
  execCommand.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
});

afterEach(cleanup);

describe("copyFromVault", () => {
  it("copies through core, marked", async () => {
    await copyFromVault(fs, "notes", "secret");
    expect(marked).toHaveBeenCalledWith("notes", "secret");
    expect(writeText).not.toHaveBeenCalled();
  });

  it("lets the browser copy, unmarked, only where core has no clipboard", async () => {
    marked.mockRejectedValueOnce(new RpcError("clipboard_unavailable", "none"));
    await copyFromVault(fs, "notes", "secret");
    expect(writeText).toHaveBeenCalledWith("secret");
  });

  it("fails any other way with nothing copied, such as a text too long for one request", async () => {
    marked.mockRejectedValueOnce(new RpcError("invalid_request", "line too long"));
    await expect(copyFromVault(fs, "notes", "secret")).rejects.toBeInstanceOf(RpcError);
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("the file manager's copy and cut", () => {
  function FileManager({ onFailed }: { onFailed: () => void }) {
    const clipboard = useVaultClipboardEvents((text) => copyFromVault(fs, "notes", text), onFailed);
    return createElement(
      "div",
      { onCopy: clipboard.onCopy, onCut: clipboard.onCut },
      createElement("textarea", { "aria-label": "editor", defaultValue: "line one secret" }),
      createElement("textarea", {
        "aria-label": "read only",
        readOnly: true,
        defaultValue: "kept text",
      }),
      createElement("input", { "aria-label": "search", defaultValue: "find me" }),
      createElement("input", { "aria-label": "password", type: "password", defaultValue: "pw" }),
      createElement("p", null, "preview text"),
    );
  }

  function show(onFailed = vi.fn()) {
    render(createElement(FileManager, { onFailed }));
    return onFailed;
  }

  function select(field: HTMLInputElement | HTMLTextAreaElement, start: number, end: number) {
    field.focus();
    field.setSelectionRange(start, end);
  }

  it("copies an editor's selection through the vault and cancels the browser's copy", () => {
    show();
    const editor = screen.getByLabelText("editor") as HTMLTextAreaElement;
    select(editor, 9, 15);
    expect(fireEvent.copy(editor)).toBe(false);
    expect(marked).toHaveBeenCalledWith("notes", "secret");
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("cuts by copying through the vault, then taking the selection out of the field", () => {
    show();
    const editor = screen.getByLabelText("editor") as HTMLTextAreaElement;
    select(editor, 0, 4);
    expect(fireEvent.cut(editor)).toBe(false);
    expect(marked).toHaveBeenCalledWith("notes", "line");
    expect(execCommand).toHaveBeenCalledWith("delete");
  });

  it("leaves a cut outside an editable field to the browser", () => {
    show();
    const readOnly = screen.getByLabelText("read only") as HTMLTextAreaElement;
    select(readOnly, 0, 4);
    expect(fireEvent.cut(readOnly)).toBe(true);
    expect(fireEvent.cut(screen.getByText("preview text"))).toBe(true);
    expect(marked).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
    // A copy there still goes through the vault.
    expect(fireEvent.copy(readOnly)).toBe(false);
    expect(marked).toHaveBeenCalledWith("notes", "kept");
  });

  it("copies an input's selection by its range", () => {
    show();
    const search = screen.getByLabelText("search") as HTMLInputElement;
    select(search, 5, 7);
    expect(fireEvent.copy(search)).toBe(false);
    expect(marked).toHaveBeenCalledWith("notes", "me");
  });

  it("copies the page's selection in the preview", () => {
    show();
    const text = screen.getByText("preview text");
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    expect(fireEvent.copy(text)).toBe(false);
    expect(marked).toHaveBeenCalledWith("notes", "preview text");
    selection?.removeAllRanges();
  });

  it("leaves an empty selection and a password field to the browser", () => {
    show();
    const editor = screen.getByLabelText("editor") as HTMLTextAreaElement;
    select(editor, 3, 3);
    expect(fireEvent.copy(editor)).toBe(true);
    const password = screen.getByLabelText("password") as HTMLInputElement;
    select(password, 0, 2);
    expect(fireEvent.copy(password)).toBe(true);
    expect(marked).not.toHaveBeenCalled();
  });

  it("says when the copy failed", async () => {
    marked.mockRejectedValueOnce(new RpcError("io_error", "refused"));
    const onFailed = show();
    const editor = screen.getByLabelText("editor") as HTMLTextAreaElement;
    select(editor, 0, 4);
    fireEvent.copy(editor);
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledOnce());
    expect(writeText).not.toHaveBeenCalled();
  });
});
