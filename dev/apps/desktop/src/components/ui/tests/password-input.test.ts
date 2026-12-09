/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_UNAVAILABLE, RpcError } from "@upriv/shared";
import { PasswordInput } from "../PasswordInput";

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

  it("reveals on revealSignal and routes manual Ctrl+C through the sensitive password clipboard", async () => {
    const outerCopy = vi.fn();
    render(
      createElement(
        "div",
        { onCopy: outerCopy },
        createElement(PasswordInput, {
          value: "Ab3!Cd4@Ef5#Gh6$Jk",
          revealSignal: 1,
          onChange: () => {},
          "aria-label": "Password",
        }),
      ),
    );
    const input = screen.getByLabelText("Password") as HTMLInputElement;
    expect(input.type).toBe("text");
    input.setSelectionRange(0, 8);
    fireEvent.copy(input);

    await waitFor(() => expect(copyPassword).toHaveBeenCalledWith("Ab3!Cd4@"));
    expect(outerCopy).not.toHaveBeenCalled();
  });

  it("re-masks when revealSignal resets to zero and ignores stale copy completions", async () => {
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
        revealSignal: 1,
        onChange: () => {},
        "aria-label": "Password",
      }),
    );
    const input = screen.getByLabelText("Password") as HTMLInputElement;
    expect(input.type).toBe("text");

    fireEvent.click(screen.getByRole("button", { name: "action.copy_password" }));

    // Edit text and reset revealSignal before the copy finishes.
    rerender(
      createElement(PasswordInput, {
        value: "second-secret",
        revealSignal: 0,
        onChange: () => {},
        "aria-label": "Password",
      }),
    );
    expect(input.type).toBe("password");

    resolveCopy();
    await Promise.resolve();
    expect(screen.queryByRole("button", { name: "action.password_copied" })).toBeNull();
    expect(screen.getByRole("button", { name: "action.copy_password" })).toBeDefined();
  });
});
