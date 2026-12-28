import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { BehindFileManager } from "../BehindFileManager";

const shell = vi.hoisted(() => ({ maximizedVaultId: null as string | null }));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: "view",
}));
vi.mock("@upriv/shared/react", () => ({ useFileManagerShell: () => shell }));

it("takes the screen out of a screen reader's way while a file manager covers it", () => {
  const read = (maximizedVaultId: string | null) => {
    shell.maximizedVaultId = maximizedVaultId;
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(createElement(BehindFileManager, null, "list"));
    });
    const { importantForAccessibility, accessibilityElementsHidden } = tree.root.findByType(
      "view" as never,
    ).props as Record<string, unknown>;
    act(() => tree.unmount());
    return [importantForAccessibility, accessibilityElementsHidden];
  };
  expect(read(null)).toEqual(["auto", false]);
  expect(read("fotos")).toEqual(["no-hide-descendants", true]);
});
