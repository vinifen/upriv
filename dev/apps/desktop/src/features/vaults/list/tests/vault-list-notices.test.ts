/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { createElement, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TooNewFile } from "@upriv/shared";
import { VaultListNotices } from "../VaultListNotices";

let tooNew: readonly TooNewFile[] = [];
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/platform/services", () => ({ useTooNew: () => tooNew }));

afterEach(() => {
  cleanup();
  tooNew = [];
});

function notices(overrides: Partial<ComponentProps<typeof VaultListNotices>> = {}): string[] {
  const { container } = render(
    createElement(VaultListNotices, { groupsUnavailable: null, lettersLost: false, ...overrides }),
  );
  return [...container.querySelectorAll("p")].map((line) => line.textContent ?? "");
}

describe("VaultListNotices", () => {
  it("says nothing while everything of the data folder shows", () => {
    expect(notices()).toEqual([]);
    expect(notices({ groupsUnavailable: "failed" })).toEqual([]);
  });

  it("says some vaults do not show while the drive lost their letters", () => {
    expect(notices({ lettersLost: true })).toEqual(["vault.list.letters_lost"]);
    expect(screen.getByRole("status")).not.toBeNull();
  });

  it("says what a newer Upriv wrote", () => {
    tooNew = [{ file: "groups", formatVersion: 2, readsUpTo: 1 }];
    expect(notices({ groupsUnavailable: "too_new" })).toEqual([
      "vault.list.too_new_banner",
      "vault.group.too_new",
    ]);
  });
});
