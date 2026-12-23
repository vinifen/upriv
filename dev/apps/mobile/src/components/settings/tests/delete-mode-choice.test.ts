import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeleteModeOptions } from "../DeleteModeChoice";

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  View: "view",
}));
vi.mock("../PolicyRadioOption", () => ({ PolicyRadioOption: "option" }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let tree: ReactTestRenderer;
afterEach(() => act(() => tree.unmount()));

describe("DeleteModeOptions", () => {
  it.each(["setting", "vault_delete", "data_folder_delete"] as const)(
    "recommends only Overwrite the keys, whichever mode is chosen (%s)",
    (describes) => {
      act(() => {
        tree = create(
          createElement(DeleteModeOptions, {
            value: "all",
            onChange: vi.fn(),
            describes,
            label: "modes",
          }),
        );
      });
      const options = tree.root.findAll((node) => (node.type as unknown) === "option");
      expect(options.map(({ props }) => [props.value, props.checked, props.badge])).toEqual([
        ["keys", false, "recommended"],
        ["none", false, undefined],
        ["all", true, undefined],
      ]);
    },
  );
});
