import { useEffect, useLayoutEffect, useState } from "react";
import { OPENING_COVER_FADE_MS, OPENING_COVER_MIN_MS } from "../domain";
import { coverToasts } from "./coverToasts";
import { scheduleTimeout } from "./schedule";

export type OpeningCoverPhase = "up" | "fading" | "gone";

interface Shown {
  phase: OpeningCoverPhase;
  /** When it came up. */
  since: number;
}

/** What is left of `ms` counted from `since`: all of it at most, also when the system's clock went back. */
function leftOf(ms: number, since: number): number {
  return Math.min(ms, Math.max(0, ms - (Date.now() - since)));
}

/**
 * The clock of the cover with the icon. It is up from the render that turns
 * `up` on, never an effect later, for at least `OPENING_COVER_MIN_MS`, so it
 * never blinks, and holds back every toast until it is gone. The first one is
 * up since the launch.
 */
export function useOpeningCover(up: boolean, sinceLaunch: () => number): OpeningCoverPhase {
  const [shown, setShown] = useState<Shown>(() => ({
    phase: "up",
    since: Date.now() - sinceLaunch(),
  }));
  if (up && shown.phase !== "up") setShown({ phase: "up", since: Date.now() });
  const { phase, since } = shown;

  const onScreen = phase !== "gone";
  useLayoutEffect(() => {
    if (!onScreen) return;
    coverToasts.cover();
    return () => coverToasts.uncover();
  }, [onScreen]);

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

  return phase;
}
