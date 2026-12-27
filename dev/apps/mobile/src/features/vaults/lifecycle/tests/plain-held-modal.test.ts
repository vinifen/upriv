import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { RpcError } from "@upriv/shared";
import type { PlainFolderWatch, PlainHeldQuestion } from "@upriv/shared/react";
import { PlainHeldModal } from "../PlainFolderModals";

vi.mock("react-native", () => ({
  Pressable: "pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/ui", () => ({
  Button: "button",
  Checkbox: "checkbox",
  Modal: ({ open, children, footer }: { open: boolean; children: ReactNode; footer: ReactNode }) =>
    open ? createElement("section", null, children, footer) : null,
  ModalFooterActions: "footer",
}));
vi.mock("@/components/PathField", () => ({ PathField: "path" }));
vi.mock("@/components/settings", () => ({ PolicyRadioOption: "option" }));
vi.mock("@/components/folder-list", () => ({ problemKey: vi.fn(), shownPath: vi.fn() }));
vi.mock("@/platform/services", () => ({}));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
  }),
}));

let tree: ReactTestRenderer;
afterEach(() => act(() => tree.unmount()));

function show(question: Partial<PlainHeldQuestion> | null) {
  const watch: PlainFolderWatch = {
    question: question && {
      vaultId: "notes",
      vaultName: "Notes",
      removed: { count: 0, paths: [] },
      shrunk: { count: 0, paths: [] },
      submitting: false,
      error: null,
      ...question,
    },
    apply: vi.fn(),
    restore: vi.fn(),
    close: vi.fn(),
  };
  act(() => {
    tree = create(createElement(PlainHeldModal, { watch }));
  });
  return watch;
}

function all(type: string): ReactTestInstance[] {
  return tree.root.findAll((node) => (node.type as unknown) === type);
}
const texts = () => all("text").map((node) => String(node.props.children));

function press(label: string) {
  const button = all("button").find((node) => node.props.label === label);
  act(() => (button?.props as { onPress(): void }).onPress());
}

it("stays closed with nothing to ask", () => {
  show(null);
  expect(all("section")).toEqual([]);
});

it("lists both kinds with their files, and how many it does not name", () => {
  show({ removed: { count: 60, paths: ["a.txt"] }, shrunk: { count: 1, paths: ["b.txt"] } });
  expect(texts()).toEqual([
    "plain.held.body Notes",
    "plain.held.removed 60",
    "a.txt",
    "plain.held.more 59",
    "plain.held.shrunk_one",
    "b.txt",
    "plain.held.restore_hint",
  ]);
});

it("sends each answer to its own button, and shows why one failed", () => {
  const watch = show({
    removed: { count: 1, paths: ["a.txt"] },
    error: new RpcError("vault_session_broken", "x"),
  });
  press("plain.held.apply");
  expect(watch.apply).toHaveBeenCalledTimes(1);
  expect(watch.restore).not.toHaveBeenCalled();
  press("plain.held.restore");
  expect(watch.restore).toHaveBeenCalledTimes(1);
  expect(texts()).toContain("error.vault_session_broken");
});
