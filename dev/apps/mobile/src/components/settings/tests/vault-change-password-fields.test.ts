import { createElement, forwardRef, useImperativeHandle } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChangePasswordFieldsState } from "@upriv/shared";
import { VaultChangePasswordFields } from "../VaultChangePasswordFields";

const focused = vi.hoisted(() => vi.fn());

vi.mock("react-native", () => ({ View: "view" }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/features/system/settings", () => ({
  useOptionalPasswordSettings: () => ({ generated_vault_length: 18 }),
}));
vi.mock("@/hooks/useGeneratePassword", () => ({
  useGeneratePassword: () => ({ available: false, failed: false, clearFailed: () => {} }),
}));
vi.mock("@/hooks/useOpeningFocus", () => ({ useOpeningFocus: () => ({ current: null }) }));
vi.mock("@/components/ui", () => ({ PasswordWeaknessNotice: "notice" }));
vi.mock("../settingsFields", () => ({
  FieldHint: "hint",
  FieldLabel: "label",
  FieldLabelRow: "label",
  GeneratePasswordButton: "button",
  PasswordInput: forwardRef(function PasswordInput(props: { value: string }, ref) {
    useImperativeHandle(ref, () => ({ focus: () => focused(props.value) }));
    return createElement("input", props);
  }),
  SwitchRow: "switch",
  Warning: "warning",
}));

let tree: ReactTestRenderer;
const onEnter = vi.fn();

function show(fields: ChangePasswordFieldsState) {
  act(() => {
    tree = create(
      createElement(VaultChangePasswordFields, {
        fields,
        onChange: vi.fn(),
        backUpFirst: true,
        onBackUpFirstChange: vi.fn(),
        weakness: null,
        onEnter,
      }),
    );
  });
}
const submit = (index: number) =>
  act(() => {
    const input = tree.root.findAll((node) => (node.type as unknown) === "input")[index];
    (input.props as { onSubmitEditing: () => void }).onSubmitEditing();
  });

beforeEach(() => vi.clearAllMocks());
afterEach(() => act(() => tree.unmount()));

it("goes from field to field with Return, then to the change", () => {
  show({ currentPassword: "old", newPassword: "new", confirmPassword: "again" });
  submit(0);
  expect(focused).toHaveBeenLastCalledWith("new");
  submit(1);
  expect(focused).toHaveBeenLastCalledWith("again");
  expect(onEnter).not.toHaveBeenCalled();
  submit(2);
  expect(onEnter).toHaveBeenCalledOnce();
});

it("stays in a field that is still empty", () => {
  show({ currentPassword: "", newPassword: "", confirmPassword: "" });
  submit(0);
  submit(1);
  expect(focused).not.toHaveBeenCalled();
});
