import { useEffect, useRef } from "react";
import { GROUP_EXPAND_MS } from "../domain";
import { scheduleAnimationFrame, scheduleTimeout } from "./schedule";

/**
 * Runs `show` after each refused Create. It waits for the section that holds
 * the problem to open, since nothing in it is in its place before that.
 */
export function useOnRefusedCreate(refusedCreates: number, show: () => void): void {
  const latest = useRef(show);
  latest.current = show;
  useEffect(() => {
    if (refusedCreates === 0) return;
    let cancelFrame: (() => void) | undefined;
    const cancelTimeout = scheduleTimeout(() => {
      cancelFrame = scheduleAnimationFrame(() => latest.current());
    }, GROUP_EXPAND_MS);
    return () => {
      cancelTimeout();
      cancelFrame?.();
    };
  }, [refusedCreates]);
}
