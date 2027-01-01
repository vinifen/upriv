/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { NO_LISTS_SAVED, createDefaultAppSettings, type AppSettings } from "@upriv/shared";
import { AppSettingsProvider, useAppSettingsContext } from "../AppSettingsContext";

const service = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));

vi.mock("@/platform/services", () => ({
  useAppSettingsService: () => service,
  useServices: () => ({ tooNew: { get: () => [] } }),
}));

afterEach(cleanup);

describe("AppSettingsProvider", () => {
  it("keeps the vault an unlock is still saving when App settings saves behind it", async () => {
    service.load.mockResolvedValue({
      settings: createDefaultAppSettings(),
      onDisk: true,
      deviceRegistry: {},
    });
    const answers: (() => void)[] = [];
    service.save.mockImplementation(
      () =>
        new Promise((resolve) => {
          answers.push(() => resolve({ ...NO_LISTS_SAVED, wrote: true }));
        }),
    );
    const { result } = renderHook(() => useAppSettingsContext(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(AppSettingsProvider, null, children),
    });
    await waitFor(() => expect(result.current).not.toBeNull());
    await act(() => result.current.reloadSettings());
    expect(result.current.settingsOnDisk).toBe(true);

    const draft: AppSettings = {
      ...result.current.settings,
      ui: { ...result.current.settings.ui, theme: "sand" },
    };
    act(() => {
      void result.current.patchSettings({ ui: { last_opened_vault: "notes" } });
      void result.current.replaceSettings(draft);
    });
    await waitFor(() => expect(service.save).toHaveBeenCalledTimes(1));
    await act(async () => answers[0]());
    await waitFor(() => expect(service.save).toHaveBeenCalledTimes(2));
    expect(service.save.mock.calls[1][0].ui).toMatchObject({
      last_opened_vault: "notes",
      theme: "sand",
    });
    await act(async () => answers[1]());
    expect(result.current.settings.ui.last_opened_vault).toBe("notes");
  });
});
