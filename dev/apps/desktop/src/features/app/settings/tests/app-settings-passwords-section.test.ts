/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PASSWORD_SETTINGS } from "@upriv/shared";
import { AppSettingsPasswordsSection } from "../appSettingsForm";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    locale: "en",
  }),
}));

afterEach(cleanup);

describe("AppSettingsPasswordsSection", () => {
  it("renders timeout, lengths with live entropy estimates, and generator explanation", () => {
    const onChange = vi.fn();
    render(
      createElement(AppSettingsPasswordsSection, {
        settings: { ...DEFAULT_PASSWORD_SETTINGS },
        onChange,
      }),
    );

    expect(
      screen.getByLabelText("modal.app_settings.field.passwords.clipboard_clear_seconds"),
    ).toHaveProperty("value", "120");
    expect(
      screen.getByLabelText("modal.app_settings.field.passwords.generated_vault_length"),
    ).toHaveProperty("value", "18");
    expect(
      screen.getByLabelText("modal.app_settings.field.passwords.generated_seven_zip_length"),
    ).toHaveProperty("value", "20");

    expect(
      screen.getByText(
        'modal.app_settings.field.passwords.entropy_estimate:{"length":"18","bits":"110"}',
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'modal.app_settings.field.passwords.entropy_estimate:{"length":"20","bits":"122"}',
      ),
    ).toBeTruthy();
    expect(screen.getByText("modal.app_settings.field.passwords.generator_info")).toBeTruthy();

    fireEvent.change(
      screen.getByLabelText("modal.app_settings.field.passwords.clipboard_clear_seconds"),
      { target: { value: "45" } },
    );
    expect(onChange).toHaveBeenCalledWith({ clipboard_clear_seconds: 45 });

    fireEvent.change(
      screen.getByLabelText("modal.app_settings.field.passwords.generated_vault_length"),
      { target: { value: "24" } },
    );
    expect(onChange).toHaveBeenCalledWith({ generated_vault_length: 24 });

    fireEvent.change(
      screen.getByLabelText("modal.app_settings.field.passwords.generated_seven_zip_length"),
      { target: { value: "32" } },
    );
    expect(onChange).toHaveBeenCalledWith({ generated_seven_zip_length: 32 });
  });
});
