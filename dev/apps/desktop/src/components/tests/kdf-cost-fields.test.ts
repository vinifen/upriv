/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { kdfChoiceFromCost, type KdfChoice } from "@upriv/shared";
import { KdfCostFields, VaultSettingsKdfSection } from "@/components/settings";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}${JSON.stringify(params)}` : key,
    locale: "en",
  }),
}));

/** The fields as a window holds them: every change kept, every one recorded. */
function show(start: KdfChoice = kdfChoiceFromCost({ memoryMib: 256, passes: 8 })) {
  const changes: KdfChoice[] = [];
  function Harness() {
    const [value, setValue] = useState(start);
    return createElement(KdfCostFields, {
      value,
      onChange: (next: KdfChoice) => {
        changes.push(next);
        setValue(next);
      },
    });
  }
  render(createElement(Harness));
  return changes;
}

function group(label: string): HTMLElement {
  return screen.getByRole("radiogroup", { name: label });
}

function radios(label: string): HTMLInputElement[] {
  return Array.from(group(label).querySelectorAll<HTMLInputElement>("input[type=radio]"));
}

function input(label: string): HTMLInputElement {
  return within(group(label)).getByRole("textbox") as HTMLInputElement;
}

const MEMORY = "modal.vault_settings.field.kdf.memory";
const PASSES = "modal.vault_settings.field.kdf.passes";

beforeAll(() => {
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  // jsdom lays nothing out: without a box in the viewport, the Select popover
  // reads its trigger as scrolled away and closes.
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({ top: 100, left: 100, right: 200, bottom: 130, width: 100, height: 30 }) as DOMRect;
});

afterEach(cleanup);

describe("KdfCostFields", () => {
  it("offers three amounts and three counts, then Another, on the vault's effort", () => {
    show();
    expect(radios(MEMORY).map((radio) => radio.value)).toEqual(["128", "256", "1024", "other"]);
    expect(radios(PASSES).map((radio) => radio.value)).toEqual(["4", "8", "16", "other"]);
    expect(radios(MEMORY).find((radio) => radio.checked)?.value).toBe("256");
    expect(radios(PASSES).find((radio) => radio.checked)?.value).toBe("8");
    // Another's input always shows, holding its start, and waits until it is chosen.
    expect(input(MEMORY).value).toBe("512");
    expect(input(MEMORY).matches(":disabled")).toBe(true);
    expect(input(PASSES).value).toBe("12");
  });

  it("fills the row width with each custom effort input and keeps the memory unit on the same row", () => {
    show();
    const memoryInput = input(MEMORY);
    const passesInput = input(PASSES);
    for (const field of [memoryInput, passesInput]) {
      expect(field.className).toContain("flex-1");
      expect(field.className).toContain("min-w-0");
      expect(field.className).not.toContain("max-w-");
    }
    const unit = within(group(MEMORY)).getByRole("combobox");
    expect(memoryInput.parentElement?.contains(unit)).toBe(true);
    expect(unit.textContent).toContain("modal.vault_settings.kdf.unit_mib");
  });

  it("chooses a radio, keeping what Another's input holds", () => {
    const changes = show();
    fireEvent.click(radios(MEMORY)[2]);
    expect(changes.at(-1)?.memory).toEqual({ radio: 1024, text: "512", last: 512, unit: "auto" });
  });

  it("reads the number in the unit chosen, keeping it, and holds it to the limits once both are left", () => {
    const changes = show(kdfChoiceFromCost({ memoryMib: 2048, passes: 8 }));
    const memory = input(MEMORY);
    const unit = within(group(MEMORY)).getByRole("combobox");
    expect(screen.getByText("modal.vault_settings.option.kdf.memory_other_desc")).toBeTruthy();

    // Auto reads 16 as GiB, over the maximum.
    fireEvent.change(memory, { target: { value: "16" } });
    expect(unit.textContent).toContain("modal.vault_settings.kdf.unit_gib");
    // Focus moving from the input to its unit select applies no limit yet.
    fireEvent.blur(memory, { relatedTarget: unit });
    expect(changes.at(-1)?.memory).toEqual({ radio: null, text: "16", last: 2048, unit: "auto" });

    fireEvent.click(unit);
    fireEvent.click(screen.getByRole("option", { name: "modal.vault_settings.kdf.unit_mib" }));
    expect(changes.at(-1)?.memory).toEqual({ radio: null, text: "16", last: 2048, unit: "MiB" });
    expect(memory.value).toBe("16");
    expect(unit.textContent).toContain("modal.vault_settings.kdf.unit_mib");
    expect(
      screen.getByText('modal.vault_settings.kdf.read.memory_under_mib{"value":"16","mib":"32"}'),
    ).toBeTruthy();
    // Auto's rule is no longer the one that reads the number.
    expect(screen.queryByText("modal.vault_settings.option.kdf.memory_other_desc")).toBeNull();

    fireEvent.blur(unit, { relatedTarget: null });
    expect(changes.at(-1)?.memory).toEqual({ radio: null, text: "32", last: 32, unit: "MiB" });
  });

  it("writes a limit in GiB when GiB is chosen", () => {
    const changes = show(kdfChoiceFromCost({ memoryMib: 2048, passes: 8 }));
    const memory = input(MEMORY);
    fireEvent.click(within(group(MEMORY)).getByRole("combobox"));
    fireEvent.click(screen.getByRole("option", { name: "modal.vault_settings.kdf.unit_gib" }));
    fireEvent.change(memory, { target: { value: "0" } });
    fireEvent.blur(memory, { relatedTarget: null });
    expect(changes.at(-1)?.memory).toEqual({ radio: null, text: "0.03125", last: 32, unit: "GiB" });
  });

  it("reads what is typed in Another, says how, and holds it to the limits when left", () => {
    const changes = show(kdfChoiceFromCost({ memoryMib: 2048, passes: 8 }));
    const memory = input(MEMORY);
    expect(memory.matches(":disabled")).toBe(false);

    fireEvent.change(memory, { target: { value: "1,5 GiB" } });
    expect(changes.at(-1)?.memory).toEqual({ radio: null, text: "1,5", last: 2048, unit: "auto" });
    expect(
      screen.getByText(
        'modal.vault_settings.kdf.read.memory_gib_exact{"value":"1.5","mib":"1536"}',
      ),
    ).toBeTruthy();
    expect(within(group(MEMORY)).getByRole("combobox").textContent).toContain(
      "modal.vault_settings.kdf.unit_gib",
    );

    fireEvent.change(memory, { target: { value: "16" } });
    expect(
      screen.getByText(
        'modal.vault_settings.kdf.read.memory_over_gib{"value":"16","mib":"8192","gib":"8"}',
      ),
    ).toBeTruthy();
    fireEvent.blur(memory);
    expect(changes.at(-1)?.memory).toEqual({
      radio: null,
      text: "8192",
      last: 8192,
      unit: "auto",
    });
    expect(memory.value).toBe("8192");
  });

  it("brings an emptied input back to its last number when it is left", () => {
    const changes = show(kdfChoiceFromCost({ memoryMib: 256, passes: 3 }));
    const passes = input(PASSES);
    fireEvent.change(passes, { target: { value: "" } });
    expect(screen.getByText('modal.vault_settings.kdf.read.passes_empty{"n":"3"}')).toBeTruthy();
    fireEvent.blur(passes);
    expect(changes.at(-1)?.passes).toEqual({ radio: null, text: "3", last: 3 });
  });

  it("focuses Another's input when chosen, without stealing focus on mount", () => {
    show(kdfChoiceFromCost({ memoryMib: 2048, passes: 8 }));
    expect(document.activeElement).not.toBe(input(MEMORY));
    cleanup();

    show();
    fireEvent.click(radios(MEMORY)[3]);
    expect(document.activeElement).toBe(input(MEMORY));
    fireEvent.click(radios(PASSES)[3]);
    expect(document.activeElement).toBe(input(PASSES));
  });

  it("wears the badge of the range Another's number falls in, only while it is chosen", () => {
    show(kdfChoiceFromCost({ memoryMib: 64, passes: 8 }));
    const other = radios(MEMORY)[3].closest("label");
    expect(other?.textContent).toContain("modal.vault_settings.badge.less_secure");
    expect(other?.textContent).toContain("modal.vault_settings.kdf.range.memory_least");
    cleanup();
    show();
    expect(radios(MEMORY)[3].closest("label")?.textContent).not.toContain(
      "modal.vault_settings.badge.less_secure",
    );
  });
});

describe("VaultSettingsKdfSection", () => {
  it("shows the effort a store's header holds, locked, and none when it is not known", () => {
    const onChange = vi.fn();
    const value = kdfChoiceFromCost({ memoryMib: 256, passes: 8 });
    render(
      createElement(VaultSettingsKdfSection, {
        value,
        onChange,
        choosesEffort: false,
        archiveKdf: { memoryMib: 1536, passes: 4 },
      }),
    );
    expect(radios(MEMORY).every((radio) => radio.disabled)).toBe(true);
    expect(radios(MEMORY).find((radio) => radio.checked)?.value).toBe("other");
    expect(input(MEMORY).value).toBe("1536");
    expect(radios(PASSES).find((radio) => radio.checked)?.value).toBe("4");
    expect(screen.getByText("modal.vault_settings.field.kdf.import_package")).toBeTruthy();
    cleanup();

    render(
      createElement(VaultSettingsKdfSection, {
        value,
        onChange,
        choosesEffort: false,
        archiveKdf: null,
      }),
    );
    expect(radios(MEMORY).some((radio) => radio.checked)).toBe(false);
    expect(radios(PASSES).some((radio) => radio.checked)).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });
});
