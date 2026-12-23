import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportBlockedItem, ImportBlockedReport } from "@upriv/shared";
import { ImportBlockedModal } from "../ImportBlockedModal";

interface ListProps {
  data: ImportBlockedItem[];
  renderItem: (line: { item: ImportBlockedItem; index: number }) => ReactNode;
  ListHeaderComponent: ReactNode;
  ListFooterComponent: ReactNode;
}

vi.mock("react-native", () => ({
  FlatList: ({ data, renderItem, ListHeaderComponent, ListFooterComponent }: ListProps) =>
    createElement(
      "list",
      null,
      ListHeaderComponent,
      data.map((item, index) => createElement("line", { key: index }, renderItem({ item, index }))),
      ListFooterComponent,
    ),
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/ui", () => ({
  Button: "button",
  Modal: ({ children, footer }: { children: ReactNode; footer: ReactNode }) =>
    createElement("section", null, children, footer),
  ModalFooterActions: "footer",
}));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
  }),
}));

let tree: ReactTestRenderer;
afterEach(() => act(() => tree.unmount()));

function show(report: ImportBlockedReport) {
  const onProceed = vi.fn();
  const onClose = vi.fn();
  act(() => {
    tree = create(createElement(ImportBlockedModal, { report, onProceed, onClose }));
  });
  return { onProceed, onClose };
}

function all(type: string): ReactTestInstance[] {
  return tree.root.findAll((node) => (node.type as unknown) === type);
}

function words(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : words(child))).join(" ");
}

const labels = () => all("button").map(({ props }) => props.label as string);

const press = (label: string) =>
  act(() => {
    all("button")
      .find(({ props }) => props.label === label)!
      .props.onPress();
  });

const REFUSED: ImportBlockedReport = {
  vaultName: "Work",
  blocked: {
    count: 4,
    items: [
      { path: "logs/a.txt", reason: "locked" },
      { path: "logs/b.txt", reason: "damaged" },
    ],
    whole: false,
  },
  stage: "refused",
};

describe("ImportBlockedModal", () => {
  it("names what cannot go in with why, counts the rest, and imports without them", () => {
    const { onProceed, onClose } = show(REFUSED);
    expect(all("line").map(words)).toEqual([
      "logs/a.txt modal.import_blocked.reason.locked",
      "logs/b.txt modal.import_blocked.reason.damaged",
    ]);
    const shown = all("text").map(words);
    expect(shown).toContain("modal.import_blocked.body");
    expect(shown).toContain("modal.import_blocked.count 4");
    expect(shown).toContain("modal.import_blocked.more 2");

    expect(labels()).toEqual(["action.cancel", "modal.import_blocked.leave_out"]);
    press("modal.import_blocked.leave_out");
    expect(onProceed).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    press("action.cancel");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("asks about an archive that unpacks to a lot, with no list", () => {
    const { onProceed, onClose } = show({
      vaultName: "Work",
      fileName: "logs.zip",
      large: { packed: 10_000_000, bytes: 9_800_000_000, files: 12 },
      stage: "large",
    });
    expect(all("list")).toEqual([]);
    const [question, ...others] = all("text").map(words);
    expect(others).toEqual([]);
    expect(question).toMatch(/^modal\.import_blocked\.body_large .*logs\.zip/);

    expect(labels()).toEqual(["action.cancel", "modal.import_blocked.import_anyway"]);
    press("modal.import_blocked.import_anyway");
    expect(onProceed).toHaveBeenCalledOnce();
    press("action.cancel");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("offers only Close when the chosen item itself is what blocks", () => {
    const { onClose } = show({
      vaultName: "Notes",
      blocked: { count: 1, items: [{ path: "Notes", reason: "missing" }], whole: true },
      stage: "refused",
    });
    expect(all("text").map(words)).toContain("modal.import_blocked.body_whole");
    expect(labels()).toEqual(["action.close"]);
    press("action.close");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("reports what a finished import left out, a folder of them in one line", () => {
    show({
      vaultName: "Trip",
      blocked: {
        count: 9,
        items: [
          { path: "Trip/day0", reason: "permission", files: 8 },
          { path: "Trip/day1/a.jpg", reason: "missing" },
        ],
        whole: false,
      },
      stage: "left_out",
    });
    expect(all("line").map(words)).toEqual([
      "Trip/day0 modal.import_blocked.folder_nothing 8 modal.import_blocked.reason.permission",
      "Trip/day1/a.jpg modal.import_blocked.reason.missing",
    ]);
    const shown = all("text").map(words);
    expect(shown).toContain("modal.import_blocked.body_left_out");
    // The folder line covers eight of the nine files, the file line the last.
    expect(shown.filter((text) => text.startsWith("modal.import_blocked.more"))).toEqual([]);
    expect(labels()).toEqual(["action.close"]);
  });
});
