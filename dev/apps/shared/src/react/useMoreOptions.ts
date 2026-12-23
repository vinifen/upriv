import { useState } from "react";
import { ROW_ROLE_GUARD_MS } from "../domain";

/** What a menu reads of an entry to place it. */
export interface MenuEntry {
  id: string;
  /** It cannot be chosen now. */
  disabled?: boolean;
  /** It is not used every day. */
  more?: boolean;
}

/** By id, whether each entry waits under More options. */
function placesOf(entries: readonly MenuEntry[]): ReadonlyMap<string, boolean> {
  return new Map(entries.map((entry) => [entry.id, waitsUnderMore(entry)]));
}

function waitsUnderMore(entry: MenuEntry): boolean {
  return entry.more === true || entry.disabled === true;
}

/**
 * The rows every menu draws, desktop and mobile. An entry with `more`, and any
 * entry that cannot be chosen now, waits under one last row, More options,
 * which puts them in its place, in their order, and keeps the menu open. When
 * nothing else would show, they show directly.
 */
export function useMoreOptions<Entry extends MenuEntry>(entries: readonly Entry[]) {
  // Read as the menu opens: an entry that turns on or off meanwhile keeps its
  // place, so no row moves under the pointer.
  const [places, setPlaces] = useState(() => placesOf(entries));
  const [shownAt, setShownAt] = useState<number | null>(null);
  const waits = (entry: Entry) => places.get(entry.id) ?? waitsUnderMore(entry);
  const first = entries.filter((entry) => !waits(entry));
  const rest = entries.filter(waits);
  const all = shownAt !== null || first.length === 0;

  return {
    rows: all ? [...first, ...rest] : first,
    /** The More options row shows, after `rows`. */
    waiting: !all && rest.length > 0,
    /** The menu opens. A menu that is mounted as it opens needs no call. */
    start: () => {
      setPlaces(placesOf(entries));
      setShownAt(null);
    },
    /** More options was pressed. */
    show: () => setShownAt(Date.now()),
    /** The entry that takes the focus as it shows up; `null` while the others wait. */
    focusId: shownAt === null ? null : (rest.find((entry) => !entry.disabled)?.id ?? null),
    /**
     * Runs a press on a row. One right after the entries showed up is the
     * second half of the press on More options, whose place they took.
     */
    press: (run: () => void) => {
      if (shownAt === null || Date.now() - shownAt >= ROW_ROLE_GUARD_MS) run();
    },
  };
}
