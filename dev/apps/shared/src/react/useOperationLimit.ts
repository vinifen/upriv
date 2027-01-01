import { useEffect, useState } from "react";
import { LOADING_APPEAR_DELAY_MS, OPERATION_LIMIT_MS } from "../domain";
import { scheduleTimeout } from "./schedule";

/**
 * A call the person cannot stop, while `active`. Both clocks start when it
 * turns active, and again with each new `attempt`.
 *
 * - `visible`: true once `LOADING_APPEAR_DELAY_MS` passed, so fast work never
 *   flashes a spinner. Nothing counts down.
 * - `timedOut`: `OPERATION_LIMIT_MS` passed. The caller clears its busy state,
 *   bumps its generation token so a late answer is ignored, and offers Retry.
 */
export function useOperationLimit(active: boolean, attempt?: number) {
  const [visible, setVisible] = useState(false);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    setVisible(false);
    setTimedOut(false);
    if (!active) return;
    const cancelAppear = scheduleTimeout(() => setVisible(true), LOADING_APPEAR_DELAY_MS);
    const cancelLimit = scheduleTimeout(() => setTimedOut(true), OPERATION_LIMIT_MS);
    return () => {
      cancelAppear();
      cancelLimit();
    };
  }, [active, attempt]);

  return { visible, timedOut };
}
