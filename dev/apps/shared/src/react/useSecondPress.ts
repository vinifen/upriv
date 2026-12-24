import { useCallback, useState } from "react";
import { ROW_ARM_CONFIRM_AFTER_MS } from "../domain";

/**
 * A window's primary action that asks for a second press while `needed`: the
 * first press arms it, and the next one runs it, unless it is the second half
 * of a double press. It has no time limit, since the window shows why it asks;
 * the window calls `disarm` when what it would run changes.
 */
export function useSecondPress(needed: boolean) {
  const [armedAt, setArmedAt] = useState<number | null>(null);
  const disarm = useCallback(() => setArmedAt(null), []);

  const press = (run: () => void) => {
    if (needed) {
      const now = Date.now();
      if (armedAt === null) {
        setArmedAt(now);
        return;
      }
      if (now - armedAt < ROW_ARM_CONFIRM_AFTER_MS) return;
    }
    setArmedAt(null);
    run();
  };

  return { armed: needed && armedAt !== null, press, disarm };
}
