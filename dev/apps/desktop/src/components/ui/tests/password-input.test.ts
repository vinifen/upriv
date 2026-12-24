/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_UNAVAILABLE, RpcError } from "@upriv/shared";
import { PasswordInput, type PasswordInputProps } from "../PasswordInput";

const copyPassword = vi.fn<(text: string) => Promise<void>>();
const writeText = vi.fn<(text: string) => Promise<void>>();

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/platform/services", () => ({
  useOptionalClipboardService: () => ({ copyPassword }),
}));

beforeEach(() => {
  copyPassword.mockReset();
  copyPassword.mockResolvedValue(undefined);
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(cleanup);

describe("PasswordInput", () => {
  it("shows the copy button only when the input has text, and copies through the sensitive service", async () => {
    const { rerender } = render(
      createElement(PasswordInput, { value: "", onChange: () => {}, "aria-label": "Password" }),
    );
    expect(screen.queryByRole("button", { name: "action.copy_password" })).toBeNull();

    rerender(
      createElement(PasswordInput, {
        value: "Ab3!Cd4@Ef5#Gh6$Jk",
        onChange: () => {},
        "aria-label": "Password",
      }),
    );
    const copyBtn = screen.getByRole("button", { name: "action.copy_password" });
    fireEvent.click(copyBtn);

    await waitFor(() => expect(copyPassword).toHaveBeenCalledWith("Ab3!Cd4@Ef5#Gh6$Jk"));
    expect(writeText).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "action.password_copied" })).toBeDefined(),
    );
  });

  it("says where the password holds a space, while it does", () => {
    const field = (value: string) =>
      createElement(PasswordInput, { value, onChange: () => {}, "aria-label": "Password" });
    const { rerender } = render(field("river"));
    expect(screen.queryByText(/^password_space/)).toBeNull();
    for (const [value, space] of [
      ["river ", "edge"],
      ["quiet river", "inner"],
      [" quiet river", "both"],
    ]) {
      rerender(field(value));
      expect(screen.getByText(/^password_space/).textContent).toBe(`password_space.${space}`);
    }
    rerender(field(""));
    expect(screen.queryByText(/^password_space/)).toBeNull();
  });

  it("leaves the spaces of a confirmation to the field it repeats", () => {
    render(
      createElement(PasswordInput, {
        value: " quiet river",
        confirmation: true,
        onChange: () => {},
        "aria-label": "Password",
      }),
    );
    expect(screen.queryByText(/^password_space/)).toBeNull();
  });

  it("falls back to the plain clipboard only when core answers clipboard_unavailable", async () => {
    copyPassword.mockRejectedValueOnce(new RpcError(CLIPBOARD_UNAVAILABLE, "none"));
    render(
      createElement(PasswordInput, {
        value: "secret-pass",
        onChange: () => {},
        "aria-label": "Password",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "action.copy_password" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("secret-pass"));
  });

  it("shows an error instead of falling back on a real clipboard failure", async () => {
    copyPassword.mockRejectedValueOnce(new RpcError("io_error", "failed"));
    render(
      createElement(PasswordInput, {
        value: "secret-pass",
        onChange: () => {},
        "aria-label": "Password",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "action.copy_password" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("action.copy_password_failed"),
    );
    expect(writeText).not.toHaveBeenCalled();
  });

  /** A field inside a parent that listens for copies, with its first eight characters selected. */
  function selected(props: Partial<PasswordInputProps> = {}) {
    const outerCopy = vi.fn();
    render(
      createElement(
        "div",
        { onCopy: outerCopy },
        createElement(PasswordInput, {
          value: "Ab3!Cd4@Ef5#Gh6$Jk",
          onChange: () => {},
          "aria-label": "Password",
          ...props,
        }),
      ),
    );
    const input = screen.getByLabelText<HTMLInputElement>("Password");
    input.setSelectionRange(0, 8);
    return { input, outerCopy };
  }

  it("routes a copy of the shown field through the sensitive password clipboard", async () => {
    const { input, outerCopy } = selected();
    fireEvent.click(screen.getByRole("button", { name: "action.show_password" }));
    expect(input.type).toBe("text");
    input.setSelectionRange(0, 8);
    fireEvent.copy(input);

    await waitFor(() => expect(copyPassword).toHaveBeenCalledWith("Ab3!Cd4@"));
    expect(outerCopy).not.toHaveBeenCalled();
  });

  it.each([
    ["Ctrl+C", { key: "c", code: "KeyC", ctrlKey: true }],
    ["Cmd+C", { key: "c", code: "KeyC", metaKey: true }],
    ["Ctrl+C with Caps Lock", { key: "C", code: "KeyC", ctrlKey: true }],
    ["Ctrl+C on a Cyrillic layout", { key: "с", code: "KeyC", ctrlKey: true }],
    ["Ctrl+Insert", { key: "Insert", code: "Insert", ctrlKey: true }],
  ])("copies the selection of the hidden field with %s", async (_name, keys) => {
    const { input } = selected();
    expect(input.type).toBe("password");
    // `false`: the browser's own handling was replaced.
    expect(fireEvent.keyDown(input, keys)).toBe(false);
    await waitFor(() => expect(copyPassword).toHaveBeenCalledWith("Ab3!Cd4@"));
    expect(input.type).toBe("password");
  });

  it("cuts from the hidden field, but not while it is read-only", async () => {
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    const cut = { key: "x", code: "KeyX", ctrlKey: true };
    fireEvent.keyDown(selected({ readOnly: true }).input, cut);
    expect(copyPassword).not.toHaveBeenCalled();
    cleanup();

    fireEvent.keyDown(selected().input, cut);
    await waitFor(() => expect(copyPassword).toHaveBeenCalledWith("Ab3!Cd4@"));
    expect(execCommand).toHaveBeenCalledExactlyOnceWith("delete");
  });

  it("leaves every other key of the hidden field alone", () => {
    const onKeyDown = vi.fn();
    const { input } = selected({ onKeyDown });
    expect(fireEvent.keyDown(input, { key: "c", code: "KeyC" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "v", code: "KeyV", ctrlKey: true })).toBe(true);
    expect(onKeyDown).toHaveBeenCalledTimes(2);
    expect(copyPassword).not.toHaveBeenCalled();
  });

  it("ignores a copy that completes after the text changed", async () => {
    let resolveCopy!: () => void;
    copyPassword.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    );

    const { rerender } = render(
      createElement(PasswordInput, {
        value: "first-secret",
        onChange: () => {},
        "aria-label": "Password",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "action.copy_password" }));

    // Edit the text before the copy finishes.
    rerender(
      createElement(PasswordInput, {
        value: "second-secret",
        onChange: () => {},
        "aria-label": "Password",
      }),
    );

    resolveCopy();
    await Promise.resolve();
    expect(screen.queryByRole("button", { name: "action.password_copied" })).toBeNull();
    expect(screen.getByRole("button", { name: "action.copy_password" })).toBeDefined();
  });
});
