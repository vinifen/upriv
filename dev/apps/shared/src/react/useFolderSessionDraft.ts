import { createContext, useCallback, useEffect, useState } from "react";
import type { FolderListService, FolderStatusList, SessionPick } from "../services";

type Entry = {
  /** Restore this choice if the person undoes a selection after reordering. */
  retained?: SessionPick["choice"];
  pick: SessionPick;
  session: NonNullable<FolderListService["session"]>;
};
type Entries = Partial<Record<FolderStatusList, Entry>>;

/** The settings window owns both lists, including when a section is hidden. */
export function useFolderSessionDraft(scope: string | null, onEdit: () => void) {
  const [entries, setEntries] = useState<Entries>({});
  useEffect(() => {
    setEntries({});
  }, [scope]);
  const stage = (list: FolderStatusList, entry: Entry | undefined) => {
    onEdit();
    setEntries((current) => ({ ...current, [list]: entry }));
  };
  const commit = useCallback(
    async (vault: string | null) => {
      for (const list of ["backup", "unlocked"] as const) {
        const entry = entries[list];
        if (entry) await entry.session(list, vault, entry.pick);
      }
    },
    [entries],
  );
  return { entries, stage, commit, dirty: Boolean(entries.backup || entries.unlocked) };
}

export const FolderSessionDraft = createContext<ReturnType<typeof useFolderSessionDraft> | null>(
  null,
);
