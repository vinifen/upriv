import { createContext, useCallback, useEffect, useRef, useState } from "react";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  heldChoice,
  listHere,
  sessionChange,
  sessionChoice,
  type Choice,
  type DeviceId,
  type FolderListPolicy,
  type SessionEdit,
  type SessionPick,
  type SettingsLists,
} from "../domain";
import type { FolderListService, FolderStatusList } from "../services";

const APP_LISTS = { unlocked_folder: APP_UNLOCKED_LIST, backup_folder: APP_BACKUP_LIST };
const VAULT_LISTS = { unlocked_folder: VAULT_UNLOCKED_LIST, backup_folder: VAULT_BACKUP_LIST };

export interface UseFolderSessionDraftOptions {
  service: FolderListService;
  /** The window shows the settings that hold the lists. Turning it off drops the draft. */
  open: boolean;
  /** The vault whose lists they are, whose id a rename changes; `null` for the app's. */
  vault: string | null;
  hereId: DeviceId | null;
  saved: SettingsLists;
  draft: SettingsLists;
  onEdit: () => void;
}

/** The choice of this run in one list of the window. */
export interface ListSessionDraft {
  /** The one core holds, as saved. */
  held: Choice<string> | null;
  edit: SessionEdit<string> | undefined;
  /** The one the draft leads to; `null` while the order decides. */
  chosen: Choice<string> | null;
  failed: boolean;
  stage: (edit: SessionEdit<string> | undefined) => void;
}

type SessionDrafts = Record<FolderStatusList, ListSessionDraft>;

/**
 * The choices of this run in the two lists of a settings window, which owns
 * them so a section that is not shown keeps its own. Save sends them after
 * the lists, so core already knows a row just added.
 */
export function useFolderSessionDraft({
  service,
  open,
  vault,
  hereId,
  saved,
  draft,
  onEdit,
}: UseFolderSessionDraftOptions) {
  const [edits, setEdits] = useState<Partial<Record<FolderStatusList, SessionEdit<string>>>>({});
  useEffect(() => setEdits({}), [open]);
  /** Whose lists the open window shows; `undefined` while it is closed. */
  const shown = useRef<string | null>();
  shown.current = open ? vault : undefined;
  const unlocked = useSessionPick(service, "unlocked_folder", vault, open);
  const backups = useSessionPick(service, "backup_folder", vault, open);

  const draftOf = (list: FolderStatusList, { pick, failed }: HeldPick) => {
    const policy: FolderListPolicy<string> = (vault === null ? APP_LISTS : VAULT_LISTS)[list];
    const before = listHere(saved[list], hereId, policy);
    const after = listHere(draft[list], hereId, policy);
    const edit = edits[list];
    const held = heldChoice(pick, before);
    const chosen = sessionChoice(edit, held, before, after);
    const stage = (next: SessionEdit<string> | undefined) => {
      onEdit();
      setEdits((current) => ({ ...current, [list]: next }));
    };
    return {
      session: { held, edit, chosen, failed, stage },
      change: sessionChange(chosen, held, before, after),
    };
  };
  const unlockedDraft = draftOf("unlocked_folder", unlocked);
  const backupsDraft = draftOf("backup_folder", backups);
  const drafts: SessionDrafts = {
    unlocked_folder: unlockedDraft.session,
    backup_folder: backupsDraft.session,
  };
  return {
    drafts,
    dirty: unlockedDraft.change !== undefined || backupsDraft.change !== undefined,
    /**
     * Each choice is core's from here on, and no edit of the window, when it
     * still shows those lists. `vault` is the one the save left them in: a
     * rename changes its id.
     */
    commit: async (vault: string | null) => {
      for (const [list, { change }, { hold }] of [
        ["backup_folder", backupsDraft, backups],
        ["unlocked_folder", unlockedDraft, unlocked],
      ] as const) {
        const pick = await service.session(list, vault, change);
        if (shown.current !== vault) continue;
        hold(pick);
        setEdits((current) => ({ ...current, [list]: undefined }));
      }
    },
  };
}

interface HeldPick {
  pick: SessionPick | null;
  failed: boolean;
}

const NO_PICK: HeldPick = { pick: null, failed: false };

/** The choice core holds for this run in one list; `hold` takes the one a save left there. */
export function useSessionPick(
  service: FolderListService,
  list: FolderStatusList,
  vault: string | null,
  enabled: boolean,
): HeldPick & { hold: (pick: SessionPick | null) => void } {
  const [held, setHeld] = useState(NO_PICK);
  const hold = useCallback((pick: SessionPick | null) => setHeld({ pick, failed: false }), []);
  useEffect(() => {
    setHeld(NO_PICK);
    if (!enabled) return;
    let current = true;
    service.session(list, vault).then(
      (pick) => {
        if (current) setHeld({ pick, failed: false });
      },
      () => {
        if (current) setHeld({ pick: null, failed: true });
      },
    );
    return () => {
      current = false;
    };
  }, [enabled, list, service, vault]);
  return { ...held, hold };
}

/** The choices of this run in the settings window around a list; `null` outside one. */
export const FolderSessionDraft = createContext<SessionDrafts | null>(null);
