import { useCallback, useEffect, useRef, useState } from "react";
import { withChosenItems, type ChosenItem } from "../domain";

interface ImportIntoItemsEvents {
  /** What was chosen changed. */
  onChange: () => void;
  /** A pick answered after the window closed: nothing holds what it chose. */
  onLate?: (items: ChosenItem[]) => void;
}

/** What the Import into vault window holds to import. */
export interface ImportIntoItems {
  items: ChosenItem[];
  /** A file or folder screen is open, or a drop is being read. */
  picking: boolean;
  /** Why the last pick failed; `null` once another starts. */
  pickError: unknown;
  /** Add what `pick` answers. One at a time: a second call meanwhile does nothing. */
  add: (pick: () => Promise<ChosenItem[]>) => void;
  remove: (index: number) => void;
}

/** The list of the Import into vault window: what was chosen so far, each item once. */
export function useImportIntoItems(events: ImportIntoItemsEvents): ImportIntoItems {
  const [items, setItems] = useState<ChosenItem[]>([]);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<unknown>(null);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const open = useRef(true);
  const pickOpen = useRef(false);

  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const add = useCallback((pick: () => Promise<ChosenItem[]>) => {
    if (pickOpen.current) return;
    pickOpen.current = true;
    setPicking(true);
    setPickError(null);
    void pick()
      .then((picked) => {
        if (picked.length === 0) return;
        if (!open.current) {
          eventsRef.current.onLate?.(picked);
          return;
        }
        setItems((current) => withChosenItems(current, picked));
        eventsRef.current.onChange();
      })
      .catch((error: unknown) => {
        if (open.current) setPickError(error);
      })
      .finally(() => {
        pickOpen.current = false;
        if (open.current) setPicking(false);
      });
  }, []);

  const remove = useCallback((index: number) => {
    setItems((current) => current.filter((_, at) => at !== index));
    eventsRef.current.onChange();
  }, []);

  return { items, picking, pickError, add, remove };
}
