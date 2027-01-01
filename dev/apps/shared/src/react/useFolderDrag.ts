import { useEffect, useRef, useState } from "react";
import { edgeScrollBy } from "../domain";
import { scheduleAnimationFrame, scheduleTimeout } from "./schedule";

/** A choice's place in its list, from 1, and its move to another one. */
export interface FolderPosition {
  place: number;
  count: number;
  move: (place: number) => void;
}

/**
 * The Position field of a choice. A typed number moves the choice at once; one
 * beyond the list's ends goes to that end. An empty field waits for a number,
 * and shows the place again once it is left.
 */
export function useFolderPosition({ place, count, move }: FolderPosition) {
  const [empty, setEmpty] = useState(false);
  return {
    value: empty ? "" : String(place),
    change: (text: string) => {
      if (!/^\d*$/.test(text)) return;
      setEmpty(!text);
      if (text) move(Math.max(1, Math.min(count, Number(text))));
    },
    onBlur: () => setEmpty(false),
  };
}

/** The pane a list scrolls in. */
export interface DragPane {
  measure: (report: (top: number, bottom: number) => void) => void;
  scrollBy: (by: number) => void;
}

/** The first frame of a drag, and one after a pause, scroll as one of this many ms at most. */
const FRAME_MS_MAX = 32;

/** A typed Position scrolls once the typing rests, so "12" does not go by place 1. */
const TYPING_REST_MS = 400;

/** How long a card that moved stays marked. */
const MOVED_MARK_MS = 1_200;

/**
 * The moves of one list: its cards by place, the one a drag is over, and the
 * card that just moved, which `reveal` brings into sight and which stays
 * marked for a moment. `reveal` keeps its identity between renders. `measure`
 * reports where a card is now, on every move of the pointer, since the page
 * may scroll meanwhile and an open editor makes its card taller. A drag held
 * near an edge of the pane around a card (`paneOf`) scrolls it while the list
 * goes on beyond that edge.
 */
export function useFolderDrag<T>(
  measure: (element: T, report: (top: number, bottom: number) => void) => void,
  reveal: (element: T) => void,
  paneOf: (element: T) => DragPane,
) {
  const nodes = useRef(new Map<number, T>());
  const bounds = useRef(new Map<number, [number, number]>());
  const pointer = useRef<number | null>(null);
  /** Ends the wait for the next frame of a drag. */
  const endFrame = useRef(() => {});
  const [target, setTarget] = useState<number | null>(null);
  const [moved, setMoved] = useState<{ place: number; typed: boolean } | null>(null);

  // This runs after the commit that moved the card, which sits at its new place.
  useEffect(() => {
    if (!moved) return;
    let end = () => {};
    const show = () => {
      const node = nodes.current.get(moved.place);
      if (node) reveal(node);
      end = scheduleTimeout(() => setMoved(null), MOVED_MARK_MS);
    };
    if (moved.typed) end = scheduleTimeout(show, TYPING_REST_MS);
    else show();
    return () => end();
  }, [moved, reveal]);

  const measureAll = () => {
    const rects = new Map<number, [number, number]>();
    bounds.current = rects;
    nodes.current.forEach((node, place) =>
      measure(node, (top, bottom) => rects.set(place, [top, bottom])),
    );
  };
  /** The place of the card closest to `y`, so the gap between two cards is never a dead spot. */
  const closest = (y: number) => {
    let place: number | null = null;
    let least = Infinity;
    for (const [other, [top, bottom]] of bounds.current) {
      const away = Math.max(top - y, y - bottom, 0);
      if (away >= least) continue;
      place = other;
      least = away;
    }
    return place;
  };
  const hover = (y: number) => {
    pointer.current = y;
    measureAll();
    setTarget(closest(y));
  };
  const scrollAtEdge = (pane: DragPane, before: number) => {
    endFrame.current = scheduleAnimationFrame(() => {
      const now = Date.now();
      const y = pointer.current;
      if (y !== null) {
        pane.measure((top, bottom) => {
          const by = edgeScrollBy(y, top, bottom, Math.min(FRAME_MS_MAX, now - before));
          const cards = [...bounds.current.values()];
          const goesOn = by < 0 ? cards.some((c) => c[0] < top) : cards.some((c) => c[1] > bottom);
          if (by === 0 || !goesOn) return;
          pane.scrollBy(by);
          hover(y);
        });
      }
      scrollAtEdge(pane, now);
    });
  };
  const stop = () => {
    endFrame.current();
    pointer.current = null;
    bounds.current = new Map();
  };
  const cancel = () => {
    stop();
    setTarget(null);
  };
  useEffect(() => () => endFrame.current(), []);
  const follow = (place: number) => setMoved({ place, typed: false });
  /** Moves the choice with its grip. */
  const carry = (position: FolderPosition, to: number) => {
    if (to === position.place || to < 1 || to > position.count) return;
    position.move(to);
    follow(to);
  };

  return {
    row: (place: number | null) => (node: T | null) => {
      if (!place) return;
      if (node) nodes.current.set(place, node);
      else nodes.current.delete(place);
    },
    /** The card about to go to `place` comes into sight there. */
    follow,
    /**
     * What a card's grip and Position field work on; `move` is the typed one.
     * `moveBy` moves the choice that many places.
     */
    position: (
      place: number | null,
      count: number,
      moveBy: (by: number) => void,
    ): FolderPosition => ({
      place: place ?? 0,
      count,
      move: (to) => {
        if (!place || to === place) return;
        setMoved({ place: to, typed: true });
        moveBy(to - place);
      },
    }),
    target,
    /** The place of the card that just moved. */
    moved: moved?.place ?? null,
    start: () => {
      const [card] = nodes.current.values();
      if (card) scrollAtEdge(paneOf(card), -Infinity);
    },
    hover: (_x: number, y: number) => hover(y),
    end: (y: number, position: FolderPosition) => {
      measureAll();
      const to = closest(y);
      cancel();
      if (to) carry(position, to);
    },
    step: (position: FolderPosition, by: number) => carry(position, position.place + by),
    cancel,
  };
}
