/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DeleteNowModal, type DeleteNowSubject } from "../DeleteNowModal";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

function show(subject: DeleteNowSubject, open = true) {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  render(
    createElement(DeleteNowModal, { open, subject, contextTitle: "Notes", onCancel, onConfirm }),
  );
  return { onCancel, onConfirm };
}

describe("DeleteNowModal", () => {
  it("asks about the vault's delete, saying what stays on the disk", () => {
    const { onConfirm, onCancel } = show("vault");
    expect(screen.getByText("modal.delete_now.title")).not.toBeNull();
    expect(screen.getByText("modal.delete_now.body")).not.toBeNull();
    expect(screen.getByText("Notes")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "modal.delete_now.confirm" }));
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("asks about the backups' delete", () => {
    const { onCancel, onConfirm } = show("backups");
    expect(screen.getByText("modal.delete_now.title_backups")).not.toBeNull();
    expect(screen.queryByText("modal.delete_now.title")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "action.cancel" }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("asks about the data folder's delete", () => {
    const { onConfirm } = show("data_folder");
    expect(screen.getByText("modal.delete_now.title_data_folder")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "modal.delete_now.confirm" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("shows nothing while closed", () => {
    show("vault", false);
    expect(screen.queryByText("modal.delete_now.title")).toBeNull();
  });
});
