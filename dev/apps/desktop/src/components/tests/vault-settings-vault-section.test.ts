/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackupsInFolder, VaultEditHold, VaultSettings } from "@upriv/shared";
import { VaultSettingsVaultSection } from "@/components/settings";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${Object.values(params).join(",")}` : key,
    locale: "en",
  }),
}));

const VAULT: VaultSettings["vault"] = {
  id: "demo",
  display_name: "Demo",
  order: 1,
  hidden: false,
};

function show(
  options: {
    displayNameLocked?: boolean;
    editHold?: VaultEditHold;
    otherBackups?: BackupsInFolder[];
  } = {},
) {
  const setTaken = vi.fn();
  render(
    createElement(VaultSettingsVaultSection, {
      settings: VAULT,
      onChange: vi.fn(),
      displayNameLocked: options.displayNameLocked,
      editHold: options.editHold,
      otherBackups: { folders: options.otherBackups ?? [], taken: false, setTaken },
      fileManager: { confirm_delete: true, confirm_suspicious_links: true },
      onFileManagerChange: vi.fn(),
    }),
  );
  return { setTaken };
}

afterEach(cleanup);

describe("VaultSettingsVaultSection", () => {
  it("shows discreet-name guidance under the vault name when unlocked", () => {
    show();
    expect(screen.getByText("modal.vault_settings.field.vault.display_name_help")).toBeTruthy();
    expect(screen.queryByText("modal.vault_settings.field.vault.display_name_locked")).toBeNull();
  });

  it("shows the lock reason under the vault name when locked", () => {
    show({ displayNameLocked: true });
    expect(screen.getByText("modal.vault_settings.field.vault.display_name_locked")).toBeTruthy();
    expect(screen.queryByText("modal.vault_settings.field.vault.display_name_help")).toBeNull();
  });

  it("offers to take the backups that are not on record here only where there are some", () => {
    show();
    expect(screen.queryByRole("switch", { name: /take_others/ })).toBeNull();
    cleanup();

    const { setTaken } = show({
      otherBackups: [
        { folder: "/usb/upriv-backups/demo", count: 3 },
        { folder: "/nas/upriv-backups/demo", count: 1 },
      ],
    });
    const field = "modal.vault_settings.field.vault";
    expect(screen.getByText(`${field}.others:/usb/upriv-backups/demo,3`)).toBeTruthy();
    expect(screen.getByText(`${field}.others_one:/nas/upriv-backups/demo`)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: /take_others/ }));
    expect(setTaken).toHaveBeenCalledWith(true);
  });
});
