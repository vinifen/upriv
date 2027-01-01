/** @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { PathLine } from "../PathLine";

afterEach(cleanup);

describe("PathLine", () => {
  it("cuts a path at its start and keeps the whole path in the text and the tooltip", () => {
    const path = "E:\\Backups\\upriv-backups\\notes";
    const { container } = render(createElement(PathLine, { path, className: "text-xs" }));
    const line = container.querySelector("p");
    expect(line?.textContent).toBe(path);
    expect(line?.title).toBe(path);
    // The ellipsis sits where the line ends: on the left of a right to left line.
    expect(line?.dir).toBe("rtl");
    expect(line?.classList.contains("truncate")).toBe(true);
    expect(line?.classList.contains("text-left")).toBe(true);
    expect(line?.classList.contains("text-xs")).toBe(true);
    // The path keeps its own order: `/` and `\` would move in a right to left line.
    expect(line?.querySelector("bdi")?.dir).toBe("ltr");
  });
});
