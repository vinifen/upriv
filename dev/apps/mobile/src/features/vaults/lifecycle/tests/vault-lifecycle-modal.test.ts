import { cloneElement, createElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { requireVaultErrorI18nKey, VAULT_ERROR_CODES, type VaultListItem } from "@upriv/shared";
import { VaultLifecycleModal } from "../VaultLifecycleModal";

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/ui", () => ({
  Modal: ({ children, footer }: { children: ReactNode; footer: ReactNode }) =>
    createElement("section", null, children, footer),
  ModalFooterActions: "footer",
  Button: "button",
  JobStepLine: "progress",
  JobStopButton: "stop",
}));
vi.mock("@/components/settings", () => ({ UnlockedFolderLineView: "folder" }));
vi.mock("@/components/settings/settingsFields", () => ({
  FieldLabel: "label",
  PasswordInput: "input",
}));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/rpc", () => ({ rpcVaultUnlockedDestination: vi.fn() }));
vi.mock("@/platform/services", () => ({
  useVaultLifecycleService: () => ({ validateLifecyclePassword: (value: string) => !!value }),
}));

let tree: ReactTestRenderer;
const onConfirm = vi.fn();
afterEach(() => {
  act(() => tree.unmount());
  vi.clearAllMocks();
});

function dialog(id: string | null, initialPassword?: string, failed = false) {
  return createElement(VaultLifecycleModal, {
    open: id !== null,
    vault: id ? ({ id, displayName: id, storageMode: "encrypted" } as VaultListItem) : null,
    initialPassword,
    submitting: initialPassword !== undefined,
    verifyError: failed
      ? { key: requireVaultErrorI18nKey(VAULT_ERROR_CODES.WRONG_PASSWORD) }
      : null,
    onConfirm,
    onClose: vi.fn(),
    onStop: vi.fn(),
    onRebuild: vi.fn(),
  });
}
const field = () =>
  tree.root.findByType("input").props as {
    value: string;
    onChangeText(text: string): void;
    onSubmitEditing(): void;
  };

it("keeps an unsuccessful try editable after the pending password is released", () => {
  act(() => {
    tree = create(dialog("a"));
  });
  act(() => field().onChangeText("attempt"));
  act(() => field().onSubmitEditing());
  expect(onConfirm).toHaveBeenCalledWith("attempt");
  act(() => tree.update(dialog("a", "attempt")));
  act(() => tree.update(dialog("a", undefined, true)));
  expect(field().value).toBe("attempt");
  act(() => field().onChangeText("retry"));
  act(() => field().onSubmitEditing());
  expect(onConfirm).toHaveBeenLastCalledWith("retry");
});

it("only restores a pending unlock and never shares the field across vaults", () => {
  act(() => {
    tree = create(dialog("a"));
  });
  act(() => field().onChangeText("discard"));
  act(() => tree.update(dialog(null)));
  act(() => tree.update(dialog("a")));
  expect(field().value).toBe("");
  act(() => tree.update(dialog(null)));
  act(() => tree.update(dialog("a", "pending")));
  expect(field().value).toBe("pending");
  act(() => field().onSubmitEditing());
  expect(onConfirm).not.toHaveBeenCalled();
  act(() => tree.update(dialog("b")));
  expect(field().value).toBe("");
});

it("says that the vault was not locked the last time, until an error shows", () => {
  const vault = {
    id: "a",
    displayName: "a",
    storageMode: "encrypted",
    uncleanClose: true,
  } as VaultListItem;
  const lines = () => tree.root.findAllByType("text").map((node) => node.props.children as string);
  act(() => {
    tree = create(cloneElement(dialog("a"), { vault }));
  });
  expect(lines()).toContain("unlock.unclean_close");
  act(() => tree.update(cloneElement(dialog("a", undefined, true), { vault })));
  expect(lines()).not.toContain("unlock.unclean_close");
});
