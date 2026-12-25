import { useCallback, useEffect, useRef, useState } from "react";

/** The person's answer about a file another app wrote while its draft was open. */
export type ChangedFileAnswer = "cancel" | "use_file" | "save_draft";

export interface ChangedFileQuestion {
  /** The file the window asks about; `null` while it is closed. */
  path: string | null;
  answer: (answer: ChangedFileAnswer) => void;
}

/** Asks what to do with a file that changed under its draft. A save waits for the answer. */
export function useChangedFileQuestion(): ChangedFileQuestion & {
  ask: (path: string) => Promise<ChangedFileAnswer>;
} {
  const [path, setPath] = useState<string | null>(null);
  const waitingRef = useRef<((answer: ChangedFileAnswer) => void) | null>(null);

  const answer = useCallback((given: ChangedFileAnswer) => {
    const waiting = waitingRef.current;
    waitingRef.current = null;
    setPath(null);
    waiting?.(given);
  }, []);

  const ask = useCallback(
    (asked: string) =>
      new Promise<ChangedFileAnswer>((resolve) => {
        waitingRef.current?.("cancel");
        waitingRef.current = resolve;
        setPath(asked);
      }),
    [],
  );

  // The file manager went away: its save writes nothing.
  useEffect(() => () => waitingRef.current?.("cancel"), []);

  return { path, ask, answer };
}
