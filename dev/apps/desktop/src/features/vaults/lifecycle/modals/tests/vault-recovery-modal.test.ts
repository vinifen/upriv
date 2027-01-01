/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlainLeftover, VaultListItem } from "@upriv/shared";
import { VaultRecoveryModal } from "../VaultRecoveryModal";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    dateFormat: { locale: "en", timeFormat: "24h", dateOrder: "day" },
  }),
}));

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

function show(row: Partial<VaultListItem>, leftover: PlainLeftover | null = null) {
  const onAction = vi.fn();
  const onDelete = vi.fn();
  const onFinishPasswordChange = vi.fn();
  render(
    createElement(VaultRecoveryModal, {
      vault: {
        id: "notes",
        displayName: "Notes",
        session: "recovery",
        storageMode: "encrypted",
        ...row,
      } as VaultListItem,
      leftover,
      open: true,
      onClose: () => {},
      onAction,
      onFinishPasswordChange,
      onDelete,
    }),
  );
  return { onAction, onDelete, onFinishPasswordChange };
}

describe("VaultRecoveryModal", () => {
  it("keeps what a cut-off import got in with the unlock, or deletes the vault", () => {
    const { onAction, onDelete } = show({ importUnfinished: true });
    expect(screen.getByText("recovery.import_unfinished")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "recovery.keep_import" }));
    expect(onAction).toHaveBeenCalledWith({ kind: "resume_store" });
    fireEvent.click(screen.getByRole("button", { name: "modal.delete_vault.title" }));
    expect(onDelete).toHaveBeenCalledOnce();
  });

  it("asks for the new password of a pending change, with no keep and no delete", () => {
    const { onAction } = show({ passwordChange: "pending" });
    expect(screen.getByText("unlock.password_change_pending")).toBeDefined();
    expect(screen.queryByRole("button", { name: "recovery.keep_import" })).toBeNull();
    expect(screen.queryByRole("button", { name: "modal.delete_vault.title" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "action.continue" }));
    expect(onAction).toHaveBeenCalledWith({ kind: "resume_store" });
  });

  it("shows nothing when the unlock window is the way on", () => {
    show({});
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("finishes a password change before it keeps an import", () => {
    const { onFinishPasswordChange } = show({
      importUnfinished: true,
      passwordChange: "unfinished",
    });
    expect(screen.queryByText("recovery.import_unfinished")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "recovery.finish_password_change" }));
    expect(onFinishPasswordChange).toHaveBeenCalledOnce();
  });

  it("names the plain-text folder a session left before it deletes it", () => {
    const { onAction } = show(
      { storageMode: "plain_text", plainLeftover: true },
      {
        path: "/home/me/upriv-unlocked/Notes",
        createdAt: "2026-05-30T12:00:00.000Z",
        found: true,
        files: 1,
        bytes: 5,
      },
    );
    expect(screen.getByText("/home/me/upriv-unlocked/Notes")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "recovery.delete_folder" }));
    expect(onAction).toHaveBeenCalledWith({ kind: "remove_folder" });
  });
});
