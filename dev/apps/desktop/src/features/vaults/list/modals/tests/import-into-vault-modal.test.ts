/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportIntoRetry, VaultListItem, VaultPipelineListStatus } from "@upriv/shared";
import type { ImportIntoJob } from "@upriv/shared/react";
import { pressStop } from "@/lib/tests/pressStop";
import { ImportIntoVaultModal } from "../ImportIntoVaultModal";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
    locale: "en",
  }),
}));
const services = vi.hoisted(() => ({
  vault: { getSettings: vi.fn() },
  create: {
    selectImportPackageForProbe: vi.fn(),
    selectImportFolder: vi.fn(),
  },
}));
vi.mock("@/platform/services", () => ({
  useVaultService: () => services.vault,
  useCreateVaultService: () => services.create,
  useOptionalClipboardService: () => null,
}));

const CLOSED: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted_dir",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
};

const PHOTOS = { path: "/home/a/Photos", fileName: "Photos" };

function settings(backupEnabled: boolean) {
  return { backup: { enabled: backupEnabled } };
}

function show(
  options: {
    pipeline?: VaultPipelineListStatus;
    job?: ImportIntoJob | null;
    retry?: ImportIntoRetry | null;
  } = {},
) {
  const onImport = vi.fn(() => true);
  const onClose = vi.fn();
  const onStop = vi.fn();
  render(
    createElement(ImportIntoVaultModal, {
      vault: CLOSED,
      pipelineListStatus: options.pipeline ?? {},
      job: options.job ?? null,
      retry: options.retry ?? null,
      onClose,
      onImport,
      onStop,
    }),
  );
  return { onImport, onClose, onStop };
}

function passwordField(): HTMLInputElement {
  return screen.getByLabelText("modal.import_into.password");
}

function importButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "modal.import_into.submit" });
}

function backupSwitch(): HTMLButtonElement {
  return screen.getByRole("switch", { name: "modal.import_into.backup" });
}

async function chooseFolder() {
  services.create.selectImportFolder.mockResolvedValue(PHOTOS);
  fireEvent.click(screen.getByRole("button", { name: "modal.import_into.choose_folder" }));
  await screen.findByText("modal.import_into.lands Photos Photos_2");
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  services.vault.getSettings.mockReset();
  services.vault.getSettings.mockResolvedValue(settings(true));
  services.create.selectImportPackageForProbe.mockReset();
  services.create.selectImportFolder.mockReset();
});
afterEach(cleanup);

describe("ImportIntoVaultModal", () => {
  it("asks for the password above the choice, and imports once both are there", async () => {
    const { onImport } = show();
    const chooseFile = screen.getByRole("button", { name: "modal.import_into.choose_file" });
    expect(
      passwordField().compareDocumentPosition(chooseFile) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(importButton().disabled).toBe(true);

    fireEvent.change(passwordField(), { target: { value: "secret" } });
    await chooseFolder();
    await waitFor(() => expect(importButton().disabled).toBe(false));
    fireEvent.click(importButton());
    expect(onImport).toHaveBeenCalledWith(
      CLOSED,
      { source: { path: "/home/a/Photos", name: "Photos", kind: "folder" }, backup: true },
      "secret",
    );
  });

  it("names where a chosen file lands, numbered before its extension", async () => {
    services.create.selectImportPackageForProbe.mockResolvedValue({
      path: "/home/a/photo.jpg",
      fileName: "photo.jpg",
    });
    show();
    fireEvent.click(screen.getByRole("button", { name: "modal.import_into.choose_file" }));
    await screen.findByText("modal.import_into.lands photo.jpg photo_2.jpg");
  });

  it("starts the switch as the vault's backups are, and waits for that read", async () => {
    let answer!: (value: ReturnType<typeof settings>) => void;
    services.vault.getSettings.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { onImport } = show();
    fireEvent.change(passwordField(), { target: { value: "secret" } });
    await chooseFolder();
    expect(backupSwitch().disabled).toBe(true);
    expect(importButton().disabled).toBe(true);

    await act(async () => answer(settings(false)));
    expect(backupSwitch().getAttribute("aria-checked")).toBe("false");
    expect(backupSwitch().disabled).toBe(false);
    // Nothing says why it is off.
    expect(screen.queryByText(/backups are off/i)).toBeNull();
    fireEvent.click(importButton());
    expect(onImport).toHaveBeenCalledWith(
      CLOSED,
      expect.objectContaining({ backup: false }),
      "secret",
    );
  });

  it("is always usable, and sends what the person turned it to", async () => {
    const { onImport } = show();
    await waitFor(() => expect(backupSwitch().getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(backupSwitch());
    expect(backupSwitch().getAttribute("aria-checked")).toBe("false");
    fireEvent.change(passwordField(), { target: { value: "secret" } });
    await chooseFolder();
    fireEvent.click(importButton());
    expect(onImport).toHaveBeenCalledWith(
      CLOSED,
      expect.objectContaining({ backup: false }),
      "secret",
    );
  });

  it("leaves the switch on when the vault's settings cannot be read", async () => {
    services.vault.getSettings.mockRejectedValue(new Error("gone"));
    show();
    await waitFor(() => expect(backupSwitch().disabled).toBe(false));
    expect(backupSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("opens again with what was chosen and the refused password marked until it is edited", async () => {
    const retry: ImportIntoRetry = {
      vaultId: "notes",
      choice: { source: { path: "/home/a/Photos", name: "Photos", kind: "folder" }, backup: false },
      errorKey: "error.wrong_password",
    };
    show({ retry });
    expect(screen.getByRole("alert").textContent).toBe("error.wrong_password");
    expect(screen.getByText("modal.import_into.lands Photos Photos_2")).toBeTruthy();
    expect(backupSwitch().getAttribute("aria-checked")).toBe("false");
    expect(services.vault.getSettings).not.toHaveBeenCalled();
    fireEvent.change(passwordField(), { target: { value: "right" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(importButton().disabled).toBe(false);
  });

  it("waits while the vault is not closed, and says why", () => {
    show({ pipeline: { exportingVaultIds: ["notes"] } });
    expect(screen.getByText("modal.import_into.locked")).toBeTruthy();
    expect(importButton().disabled).toBe(true);
  });

  it("shows the import that runs, with Stop in Import's place", () => {
    const job: ImportIntoJob = {
      vaultId: "notes",
      vaultName: "Notes",
      sourceName: "Photos",
      id: "job-1",
      startedAt: Date.now(),
      progress: { bytesDone: 0, bytesTotal: 0, stoppable: true },
      stoppingSince: null,
    };
    const { onStop } = show({ job });
    expect(screen.queryByLabelText("modal.import_into.password")).toBeNull();
    expect(screen.getByText("modal.import_into.running Photos")).toBeTruthy();
    pressStop(screen.getByRole("button", { name: "action.stop" }));
    expect(onStop).toHaveBeenCalled();
  });
});
