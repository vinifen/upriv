import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { BehindFileManager } from "../BehindFileManager";

const shell = vi.hoisted(() => ({ maximizedVaultId: null as string | null }));
vi.mock("react-native", () => ({ StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock("@/components/ui", () => ({ CoveredScreen: "covered-screen" }));
vi.mock("@upriv/shared/react", () => ({ useFileManagerShell: () => shell }));

it("counts the screen as covered while a file manager is over it", () => {
  const covered = (maximizedVaultId: string | null) => {
    shell.maximizedVaultId = maximizedVaultId;
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(createElement(BehindFileManager, null, "list"));
    });
    const { props } = tree.root.findByType("covered-screen" as never);
    act(() => tree.unmount());
    return (props as { covered: boolean }).covered;
  };
  expect(covered(null)).toBe(false);
  expect(covered("fotos")).toBe(true);
});
