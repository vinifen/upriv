import { useEffect, useState } from "react";
import { SKELETON_APPEAR_DELAY_MS } from "../domain";
import { scheduleTimeout } from "./schedule";

/**
 * Whether a skeleton draws its bars yet: `SKELETON_APPEAR_DELAY_MS` after it
 * mounts. It takes its room from the start, so nothing moves.
 */
export function useSkeletonDrawn(): boolean {
  const [drawn, setDrawn] = useState(false);
  useEffect(() => scheduleTimeout(() => setDrawn(true), SKELETON_APPEAR_DELAY_MS), []);
  return drawn;
}
