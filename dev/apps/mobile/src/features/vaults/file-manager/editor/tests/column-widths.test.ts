import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it } from "vitest";
import { columnWidths, useColumnWidths } from "../useColumnWidths";

describe("columnWidths", () => {
  it("takes the widest text of each column, and 0 where none was measured", () => {
    expect(columnWidths([[40, 90], [120], [60, 30]], 3)).toEqual([120, 90, 0]);
    expect(columnWidths([], 2)).toEqual([0, 0]);
  });

  it("passes over a row that was not measured yet", () => {
    const cells: number[][] = [];
    cells[2] = [50];
    expect(columnWidths(cells, 1)).toEqual([50]);
  });
});

describe("useColumnWidths", () => {
  let table: ReturnType<typeof useColumnWidths>;
  let draws = 0;
  let tree: ReactTestRenderer;
  const Table = ({ rows }: { rows: number }) => {
    table = useColumnWidths(rows, 2);
    draws += 1;
    return null;
  };
  const measure = (...cell: [row: number, column: number, width: number]) =>
    act(() => table.measure(...cell));
  const render = (rows: number) =>
    act(() => {
      tree = create(createElement(Table, { rows }));
    });

  afterEach(() => {
    act(() => tree.unmount());
    draws = 0;
  });

  it("draws again only when a column's widest text changes", () => {
    render(2);
    measure(0, 0, 80);
    expect(table.widths).toEqual([80, 0]);
    const before = draws;
    measure(1, 0, 60);
    expect(draws).toBe(before);
    measure(1, 0, 100);
    expect(table.widths).toEqual([100, 0]);
  });

  it("narrows a column when its widest text gets narrower, or its row goes", () => {
    render(3);
    measure(0, 1, 50);
    measure(1, 1, 200);
    measure(2, 1, 90);
    measure(1, 1, 70);
    expect(table.widths).toEqual([0, 90]);
    act(() => tree.update(createElement(Table, { rows: 2 })));
    expect(table.widths).toEqual([0, 70]);
  });
});
