import { createContext, useContext, useId, useState } from "react";
import { ROW_ROLE_GUARD_MS } from "../domain";
import { useRowArming } from "./useRowArming";

export const ConfirmStopContext = createContext(true);

/** Keep the second half of a double press on Start from reaching Stop. */
export function useJobStop(enabled: boolean, onStop: () => void) {
  const confirm = useContext(ConfirmStopContext);
  const key = "job-stop:" + useId();
  const [shownAt] = useState(() => Date.now());
  const { armed, press } = useRowArming(key, enabled ? "stop" : "disabled", confirm);
  return {
    key,
    armed: enabled && confirm && armed,
    stop() {
      if (enabled && Date.now() - shownAt >= ROW_ROLE_GUARD_MS) press(onStop);
    },
  };
}
