/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PasswordWeaknessNotice } from "../PasswordWeaknessNotice";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));

afterEach(cleanup);

describe("PasswordWeaknessNotice", () => {
  it.each(["too_short", "predictable", "common", "public", "current", "edge_space"] as const)(
    "says what %s means",
    (weakness) => {
      render(createElement(PasswordWeaknessNotice, { weaknesses: [weakness] }));
      expect(screen.getByText(`password_weakness.${weakness}`)).toBeTruthy();
    },
  );

  it("draws one line for each", () => {
    const { container } = render(
      createElement(PasswordWeaknessNotice, { weaknesses: ["too_short", "edge_space"] }),
    );
    expect(Array.from(container.querySelectorAll("p"), (line) => line.textContent)).toEqual([
      "password_weakness.too_short",
      "password_weakness.edge_space",
    ]);
  });

  it("shows nothing when nothing is wrong, and keeps its place for screen readers", () => {
    const { container } = render(
      createElement(PasswordWeaknessNotice, { weaknesses: [], id: "n" }),
    );
    const region = container.querySelector("#n");
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(region?.textContent).toBe("");
  });
});
