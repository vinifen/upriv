import { useEffect, useRef, useState } from "react";
import { LOADING_APPEAR_DELAY_MS, OPENING_COVER_FADE_MS, OPENING_COVER_MIN_MS } from "../domain";
import { scheduleTimeout } from "./schedule";

interface Shown {
  phase: "up" | "fading" | "gone";
  /** When it came up. */
  since: number;
  /** What it says under the icon, in the language it first said it. */
  line: string | null;
}

export type OpeningCoverPhase = Shown["phase"];

/** What is left of `ms` counted from `since`: all of it at most, also when the system's clock went back. */
function leftOf(ms: number, since: number): number {
  return Math.min(ms, Math.max(0, ms - (Date.now() - since)));
}

/**
 * The clock of the cover with the icon. It is up from the render that turns
 * `up` on, never an effect later, for at least `OPENING_COVER_MIN_MS`, so it
 * never blinks, and `line` shows under the icon past
 * `LOADING_APPEAR_DELAY_MS`. The first one is up since the launch.
 */
export function useOpeningCover(up: boolean, line: string, sinceLaunch: () => number): Shown {
  const [shown, setShown] = useState<Shown>(() => ({
    phase: "up",
    since: Date.now() - sinceLaunch(),
    line: null,
  }));
  if (up && shown.phase !== "up") setShown({ phase: "up", since: Date.now(), line: null });
  const { phase, since } = shown;
  const lineRef = useRef(line);
  lineRef.current = line;

  useEffect(() => {
    if (phase !== "up") return;
    return scheduleTimeout(
      () => setShown((current) => ({ ...current, line: lineRef.current })),
      leftOf(LOADING_APPEAR_DELAY_MS, since),
    );
  }, [phase, since]);

  useEffect(() => {
    if (phase !== "up" || up) return;
    return scheduleTimeout(
      () => setShown((current) => ({ ...current, phase: "fading" })),
      leftOf(OPENING_COVER_MIN_MS, since),
    );
  }, [phase, since, up]);

  useEffect(() => {
    if (phase !== "fading") return;
    return scheduleTimeout(
      () => setShown((current) => ({ ...current, phase: "gone" })),
      OPENING_COVER_FADE_MS,
    );
  }, [phase]);

  return shown;
}
