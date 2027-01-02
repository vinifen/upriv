import { useCallback, useEffect, useState } from "react";

export interface CloseQuestionOptions {
  dirty: boolean;
  /** Values already being saved are not unsaved: the window closes and the save goes on. */
  saving: boolean;
  onClose: () => void;
  /** Drops what closing alone would keep for the next time the window opens. */
  onDiscard?: () => void;
}

/** A window left with unsaved edits asks before it drops them. */
export function useCloseQuestion({ dirty, saving, onClose, onDiscard }: CloseQuestionOptions) {
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (!dirty) setAsking(false);
  }, [dirty]);

  const keepEditing = useCallback(() => setAsking(false), []);

  const requestClose = () => {
    if (dirty && !saving) {
      // Escape or a press outside takes an open question back.
      setAsking(!asking);
      return;
    }
    setAsking(false);
    onClose();
  };

  const discard = () => {
    setAsking(false);
    onDiscard?.();
    onClose();
  };

  return { asking, requestClose, keepEditing, discard };
}

export type CloseQuestion = ReturnType<typeof useCloseQuestion>;
