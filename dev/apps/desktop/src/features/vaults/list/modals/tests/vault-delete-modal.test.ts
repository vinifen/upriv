/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { VaultListItem, VaultPipelineListStatus } from "@upriv/shared";
import type { DeleteQueueView } from "@upriv/shared/react";
import { VaultDeleteModal } from "../VaultDeleteModal";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
    locale: "en",
  }),
}));
vi.mock("@/platform/services", () => ({ useVaultService: () => ({ canDeleteVault: true }) }));

const CLOSED: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted_dir",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
  note: "",
};

const EMPTY_QUEUE: DeleteQueueView = { running: null, waiting: [], deleteNowOffered: false };

function show(
  vault: VaultListItem | null,
  options: { pipeline?: VaultPipelineListStatus; queue?: DeleteQueueView } = {},
) {
  const onDelete = vi.fn(() => true);
  const onCancel = vi.fn();
  const onClose = vi.fn();
  const element = (current: VaultListItem | null) =>
    createElement(VaultDeleteModal, {
      vault: current,
      pipelineListStatus: options.pipeline ?? {},
      queue: options.queue ?? EMPTY_QUEUE,
      onClose,
      onDelete,
      onCancel,
    });
  const { rerender } = render(element(vault));
  return {
    onDelete,
    onCancel,
    onClose,
    show: (next: VaultListItem | null) => rerender(element(next)),
  };
}

function confirmField(): HTMLInputElement {
  return screen.getByLabelText("modal.delete_vault.confirm");
}

function deleteButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "modal.delete_vault.submit" });
}

function modeRadio(mode: "keys" | "none" | "all"): HTMLInputElement {
  return screen.getByRole("radio", { name: new RegExp(`modal\\.delete_mode\\.${mode}\\.title`) });
}

function runningDelete(mode: "keys" | "none" | "all"): NonNullable<DeleteQueueView["running"]> {
  return {
    kind: "vault",
    vaultId: "notes",
    displayName: "Notes",
    mode,
    outsideBackups: false,
    now: false,
    id: "job-1",
    startedAt: Date.now(),
    progress: { bytesDone: 1, bytesTotal: 4, stoppable: true, step: "overwriting_keys" },
    stoppingSince: null,
  };
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(cleanup);

describe("Delete vault window", () => {
  it("is closed while no vault is chosen", () => {
    show(null);
    expect(screen.queryByText("modal.delete_vault.title")).toBeNull();
  });

  it("starts on Overwrite the keys when the row names no setting, in the order shown", () => {
    show(CLOSED);
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((radio) => radio.value)).toEqual(["keys", "none", "all"]);
    expect(modeRadio("keys").checked).toBe(true);
    expect(modeRadio("keys").closest("label")?.textContent).toContain(
      "modal.settings.badge.recommended",
    );
    expect(modeRadio("keys").closest("label")?.textContent).toContain(
      "modal.settings.badge.in_use",
    );
    expect(modeRadio("all").closest("label")?.textContent).toContain(
      "modal.settings.badge.not_recommended",
    );
    expect(screen.getByText("modal.delete_mode.note")).not.toBeNull();
  });

  it("starts on the vault's Overwriting mode, which wears In use, and sends another chosen", () => {
    const { onDelete } = show({ ...CLOSED, overwrite: "all" });
    expect(modeRadio("all").checked).toBe(true);
    expect(screen.getAllByText("modal.settings.badge.in_use")).toHaveLength(1);
    expect(modeRadio("all").closest("label")?.textContent).toContain("modal.settings.badge.in_use");
    expect(modeRadio("keys").closest("label")?.textContent).not.toContain(
      "modal.settings.badge.in_use",
    );
    fireEvent.click(modeRadio("none"));
    fireEvent.change(confirmField(), { target: { value: "notes" } });
    fireEvent.click(deleteButton());
    expect(onDelete).toHaveBeenCalledWith("notes", { mode: "none", outsideBackups: false });
  });

  it("waits until the vault ID is typed, then puts the delete in the queue", () => {
    const { onDelete } = show(CLOSED);
    expect(deleteButton().disabled).toBe(true);
    fireEvent.change(confirmField(), { target: { value: "Notes" } });
    expect(deleteButton().disabled).toBe(true);
    fireEvent.change(confirmField(), { target: { value: " notes " } });
    expect(deleteButton().disabled).toBe(false);
    fireEvent.click(deleteButton());
    expect(onDelete).toHaveBeenCalledWith("notes", { mode: "keys", outsideBackups: false });
    expect(confirmField().value).toBe("");
  });

  it("sends the mode chosen", () => {
    const { onDelete } = show(CLOSED);
    fireEvent.click(modeRadio("all"));
    expect(modeRadio("all").checked).toBe(true);
    fireEvent.change(confirmField(), { target: { value: "notes" } });
    fireEvent.click(deleteButton());
    expect(onDelete).toHaveBeenCalledWith("notes", { mode: "all", outsideBackups: false });
  });

  it("runs from Enter in the field once the ID is typed", () => {
    const { onDelete } = show(CLOSED);
    fireEvent.keyDown(confirmField(), { key: "Enter" });
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.change(confirmField(), { target: { value: "notes" } });
    fireEvent.keyDown(confirmField(), { key: "Enter" });
    expect(onDelete).toHaveBeenCalledWith("notes", { mode: "keys", outsideBackups: false });
  });

  it("always shows the outside-backups switch, off and disabled with a line while the vault keeps none", () => {
    const first = show(CLOSED);
    const none = screen.getByRole("switch");
    expect(none.getAttribute("aria-checked")).toBe("false");
    expect((none as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("modal.delete_vault.outside_backups_none")).not.toBeNull();
    expect(screen.queryByText("modal.delete_vault.outside_backups_help")).toBeNull();
    fireEvent.change(confirmField(), { target: { value: "notes" } });
    fireEvent.click(deleteButton());
    expect(first.onDelete).toHaveBeenCalledWith("notes", { mode: "keys", outsideBackups: false });
    cleanup();

    const { onDelete } = show({ ...CLOSED, outsideBackups: true });
    const some = screen.getByRole("switch");
    expect((some as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText("modal.delete_vault.outside_backups_help")).not.toBeNull();
    fireEvent.click(some);
    fireEvent.change(confirmField(), { target: { value: "notes" } });
    fireEvent.click(deleteButton());
    expect(onDelete).toHaveBeenCalledWith("notes", { mode: "keys", outsideBackups: true });
  });

  it("sends no outside backups once the row says it has none, though the switch was on", () => {
    const view = show({ ...CLOSED, outsideBackups: true });
    fireEvent.click(screen.getByRole("switch"));
    view.show({ ...CLOSED, outsideBackups: false });
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
    fireEvent.change(confirmField(), { target: { value: "notes" } });
    fireEvent.click(deleteButton());
    expect(view.onDelete).toHaveBeenCalledWith("notes", { mode: "keys", outsideBackups: false });
  });

  it("says why it waits while the vault is open, and does not start", () => {
    const { onDelete } = show({ ...CLOSED, session: "open" });
    expect(screen.getByText("modal.delete_vault.hold.busy")).not.toBeNull();
    expect(confirmField().disabled).toBe(true);
    expect(modeRadio("keys").disabled).toBe(true);
    expect(deleteButton().disabled).toBe(true);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("offers Continue on a delete that did not finish, in the mode it began with", () => {
    const { onDelete } = show({
      ...CLOSED,
      session: "deleting",
      deleteUnfinished: true,
      deleteMode: "all",
    });
    expect(
      screen.getByText("modal.delete_vault.unfinished modal.delete_mode.all.title"),
    ).not.toBeNull();
    expect(screen.queryByLabelText("modal.delete_vault.confirm")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "action.continue_delete" }));
    expect(onDelete).toHaveBeenCalledWith("notes", { mode: "all", outsideBackups: false });
  });

  it("says a delete waits its turn, and Cancel takes it out of the queue", () => {
    const queue: DeleteQueueView = {
      running: null,
      waiting: [
        {
          kind: "vault",
          vaultId: "notes",
          displayName: "Notes",
          mode: "keys",
          outsideBackups: false,
          now: false,
          id: "wait-1",
        },
      ],
      deleteNowOffered: false,
    };
    const { onCancel, onClose } = show(
      { ...CLOSED, session: "deleting" },
      { pipeline: { deletingVaultIds: ["notes"] }, queue },
    );
    expect(screen.getByText("vault.status.queued")).not.toBeNull();
    expect(screen.getByText("modal.delete.queued_note")).not.toBeNull();
    expect(screen.queryByLabelText("modal.delete_vault.confirm")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "action.cancel" }));
    expect(onCancel).toHaveBeenCalledWith("wait-1");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows a running delete's progress in place of its fields, with the Delete now line while it applies", () => {
    show(
      { ...CLOSED, session: "deleting" },
      {
        pipeline: { deletingVaultIds: ["notes"] },
        queue: { running: runningDelete("keys"), waiting: [], deleteNowOffered: true },
      },
    );
    expect(screen.getByRole("progressbar")).not.toBeNull();
    expect(screen.getByText("modal.delete_vault.running")).not.toBeNull();
    expect(screen.getByText("modal.delete_vault.running_delete_now")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "modal.delete_vault.submit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "action.continue_delete" })).toBeNull();
    expect(screen.queryByRole("button", { name: "action.cancel" })).toBeNull();
    cleanup();
    show(
      { ...CLOSED, session: "deleting" },
      {
        pipeline: { deletingVaultIds: ["notes"] },
        queue: { running: runningDelete("none"), waiting: [], deleteNowOffered: false },
      },
    );
    expect(screen.getByText("modal.delete_vault.running")).not.toBeNull();
    expect(screen.queryByText("modal.delete_vault.running_delete_now")).toBeNull();
  });

  it("shows the form while another vault's delete runs", () => {
    const other = { ...runningDelete("keys"), vaultId: "work" };
    show(CLOSED, { queue: { running: other, waiting: [], deleteNowOffered: true } });
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(confirmField().disabled).toBe(false);
  });

  it("starts over each time it opens", () => {
    const view = show(CLOSED);
    fireEvent.click(modeRadio("none"));
    fireEvent.change(confirmField(), { target: { value: "notes" } });
    view.show(null);
    view.show(CLOSED);
    expect(confirmField().value).toBe("");
    expect(modeRadio("keys").checked).toBe(true);
    expect(deleteButton().disabled).toBe(true);
  });
});
