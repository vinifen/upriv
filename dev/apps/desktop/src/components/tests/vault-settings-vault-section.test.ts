/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VaultConfigEditHold, VaultSettingsConfig } from "@upriv/shared";
import { VaultSettingsVaultSection } from "@/components/settings";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));

const VAULT: VaultSettingsConfig["vault"] = {
  id: "demo",
  display_name: "Demo",
  order: 1,
  hidden: false,
};

function show(
  options: {
    displayNameLocked?: boolean;
    editHold?: VaultConfigEditHold;
  } = {},
) {
  render(
    createElement(VaultSettingsVaultSection, {
      config: VAULT,
      onChange: vi.fn(),
      displayNameLocked: options.displayNameLocked,
      editHold: options.editHold,
      fileManager: { confirm_delete: true, confirm_suspicious_links: true },
      onFileManagerChange: vi.fn(),
    }),
  );
}

afterEach(cleanup);

describe("VaultSettingsVaultSection", () => {
  it("shows discreet-name guidance under the vault name when unlocked", () => {
    show();
    expect(screen.getByText("modal.settings.field.vault.display_name_help")).toBeTruthy();
    expect(screen.queryByText("modal.settings.field.vault.display_name_locked")).toBeNull();
  });

  it("shows the lock reason under the vault name when locked", () => {
    show({ displayNameLocked: true });
    expect(screen.getByText("modal.settings.field.vault.display_name_locked")).toBeTruthy();
    expect(screen.queryByText("modal.settings.field.vault.display_name_help")).toBeNull();
  });
});
