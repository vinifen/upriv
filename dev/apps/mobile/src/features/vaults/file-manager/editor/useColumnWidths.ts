import { useCallback, useReducer, useRef } from "react";

/** How wide each column's text is, from its cells' widths by row, then by column. */
export function columnWidths(cells: readonly (readonly number[])[], columns: number): number[] {
  return Array.from({ length: columns }, (_, column) =>
    cells.reduce((widest, row) => Math.max(widest, row?.[column] ?? 0), 0),
  );
}

/**
 * The columns of a table drawn row by row, each as wide as the widest text it
 * holds. A phone lays each row out on its own, so every cell says how wide its
 * text is (`measure`) and its column takes the widest one.
 */
export function useColumnWidths(rows: number, columns: number) {
  const cells = useRef<number[][]>([]);
  const [, draw] = useReducer((count: number) => count + 1, 0);

  const measure = useCallback((row: number, column: number, width: number) => {
    const widest = () => columnWidths(cells.current, column + 1)[column];
    const before = widest();
    (cells.current[row] ??= [])[column] = width;
    if (widest() !== before) draw();
  }, []);

  return { widths: columnWidths(cells.current.slice(0, rows), columns), measure };
}
