import { useCallback, useEffect, useRef, useState } from "react";
import { createPickedFolderHold } from "@/lib/pickedFolderHold";
import { usePickedFolderGrants, useDataFolderService } from "@/platform/services";

/**
 * A folder an export writes into. A phone folder comes from the picker only:
 * it is a storage-access grant, and a typed path is not one.
 */
export interface ExportFolder {
  /** The picked folder; empty until one is chosen. */
  path: string;
  picking: boolean;
  pickFailed: boolean;
  /** Opens the folder picker: the field's Choose folder button, and nothing else. */
  choose: () => void;
  /** The window closed: a pick still open is let go when it answers. The folder stays. */
  cancelPick: () => void;
}

/**
 * State of one export folder field. The picked folder keeps its grant while
 * its owner is mounted, also when the window closes, and lets it go when
 * another is picked or the owner goes away. `pickerTitle` names the folder in
 * the picker.
 */
export function useExportFolder(pickerTitle: string): ExportFolder {
  const dataFolder = useDataFolderService();
  const grants = usePickedFolderGrants();
  const [hold] = useState(() => createPickedFolderHold(grants));
  const [path, setPath] = useState("");
  const [picking, setPicking] = useState(false);
  const [pickFailed, setPickFailed] = useState(false);
  /** One picker at a time, also between a press and the render that disables the button. */
  const pickOpen = useRef(false);
  /** Bumped by `cancelPick`, so a pick still open when the window closed is not kept. */
  const pickGen = useRef(0);

  useEffect(() => () => hold.keep([]), [hold]);

  const choose = useCallback(() => {
    if (pickOpen.current) return;
    pickOpen.current = true;
    const gen = pickGen.current;
    setPicking(true);
    setPickFailed(false);
    void dataFolder
      .pickFolder(path || null, pickerTitle)
      .then((picked) => {
        const folder = picked?.trim();
        if (!folder) return;
        if (gen !== pickGen.current) {
          hold.drop(folder);
          return;
        }
        hold.keep([folder]);
        setPath(folder);
      })
      .catch(() => {
        if (gen === pickGen.current) setPickFailed(true);
      })
      .finally(() => {
        pickOpen.current = false;
        setPicking(false);
      });
  }, [hold, path, pickerTitle, dataFolder]);

  const cancelPick = useCallback(() => {
    pickGen.current += 1;
    setPickFailed(false);
  }, []);

  return { path, picking, pickFailed, choose, cancelPick };
}
