/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VaultSettingsConfig } from "@upriv/shared";
import { VaultSettingsOverwritingSection } from "@/components/settings";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));

const SECURITY: VaultSettingsConfig["security"] = {
  overwrite: "keys",
  hide_sizes: true,
};

function show(
  options: { security?: Partial<VaultSettingsConfig["security"]>; plaintext?: boolean } = {},
) {
  const onChange = vi.fn();
  render(
    createElement(VaultSettingsOverwritingSection, {
      config: { ...SECURITY, ...options.security },
      plaintext: options.plaintext ?? false,
      onChange,
    }),
  );
  return onChange;
}

function option(mode: "keys" | "none" | "all"): HTMLInputElement {
  return screen.getByRole("radio", { name: new RegExp(`modal\\.delete_mode\\.${mode}\\.title`) });
}

afterEach(cleanup);

describe("VaultSettingsOverwritingSection", () => {
  it("offers the three modes in order, each said of what the vault lets go of", () => {
    show({ security: { overwrite: "all" } });
    const group = screen.getByRole("radiogroup", { name: "modal.settings.section.overwriting" });
    const radios = Array.from(group.querySelectorAll<HTMLInputElement>("input[type=radio]"));
    expect(radios.map((radio) => radio.value)).toEqual(["keys", "none", "all"]);
    expect(option("all").checked).toBe(true);
    for (const mode of ["keys", "none", "all"] as const) {
      expect(option(mode).closest("label")?.textContent).toContain(
        `modal.settings.field.overwrite.${mode}.description`,
      );
    }
    expect(screen.getByText("modal.settings.field.overwrite.intro")).toBeTruthy();
    expect(screen.getByText("modal.settings.field.overwrite.note")).toBeTruthy();
  });

  it("recommends Overwrite the keys, whichever mode is chosen", () => {
    show({ security: { overwrite: "all" } });
    const badge = screen.getByText(/^modal\.settings\.badge\./);
    expect(badge.textContent).toBe("modal.settings.badge.recommended");
    expect(option("keys").closest("label")?.contains(badge)).toBe(true);
  });

  it("saves the mode chosen and the size switch below the note", () => {
    const onChange = show();
    fireEvent.click(option("none"));
    expect(onChange).toHaveBeenLastCalledWith({ overwrite: "none" });
    const sizes = screen.getByRole("switch", { name: "modal.settings.field.hide_sizes.title" });
    expect(sizes.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sizes);
    expect(onChange).toHaveBeenLastCalledWith({ hide_sizes: false });
    expect(screen.getByText("modal.settings.field.hide_sizes.description")).toBeTruthy();
  });

  it("says how its plain-text folder is wiped only while the vault stores plain text", () => {
    show();
    expect(screen.queryByText("modal.settings.field.overwrite.plain_note")).toBeNull();
    cleanup();
    show({ plaintext: true });
    expect(screen.getByText("modal.settings.field.overwrite.plain_note")).toBeTruthy();
  });
});
