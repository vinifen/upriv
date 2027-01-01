/**
 * The primary action of Setup (Continue) and of the Data folder window
 * (Apply): what the first data folder of the list still needs before it may
 * run, read from that folder's status (`folder_status` of the data folder
 * list), and what it does, as notes: Continue shows them above its button,
 * Apply while it asks for its second press.
 */

import type { I18nKey } from "../../i18n/catalog";
import {
  dataFolderVolumeWarning,
  isAway,
  type DataFolderStatus,
  type ListTranslate,
} from "../folder-lists";

/** Continue (Setup) vs Apply (Data folder window). */
export type DataFolderPrimaryAction = "continue" | "apply";

/** What the primary action does to the folder it names. */
export interface DataFolderNote {
  key: I18nKey;
  params?: Record<string, string>;
}

export interface DataFolderChoiceGate {
  /** True while the primary action waits. */
  blocksPrimary: boolean;
  /** The first choice wears attention: it misses a step the person can take. */
  attention: boolean;
  /** Why its folder cannot be used, when it cannot. It brings Check again. */
  problem?: I18nKey;
  /** What the primary action does here, beyond opening a data folder that is there. */
  notes?: readonly DataFolderNote[];
}

export const DATA_FOLDER_CHOICE_GATE_IDLE: DataFolderChoiceGate = {
  blocksPrimary: false,
  attention: false,
};

function blocked(problem: I18nKey): DataFolderChoiceGate {
  return { blocksPrimary: true, attention: true, problem };
}

const CREATE_NOTES = {
  apply: {
    inFolder: "modal.data_folder.apply_confirm_note.create",
    newFolder: "modal.data_folder.apply_confirm_note.create_folder",
    phoneDefault: "modal.data_folder.apply_confirm_note.phone_default",
  },
  continue: {
    inFolder: "modal.data_folder_gate.continue_note.create",
    newFolder: "modal.data_folder_gate.continue_note.create_folder",
    // Setup's text and the choice's card say it.
    phoneDefault: null,
  },
} as const satisfies Record<DataFolderPrimaryAction, Record<string, I18nKey | null>>;

function noted(key: I18nKey | null, folder: string | null): DataFolderChoiceGate {
  if (!key) return DATA_FOLDER_CHOICE_GATE_IDLE;
  return {
    blocksPrimary: false,
    attention: false,
    notes: [{ key, params: { folder: folder ?? "" } }],
  };
}

/** The notes of `gate`, as the footer shows them. */
export function dataFolderNoteTexts({ notes = [] }: DataFolderChoiceGate, t: ListTranslate) {
  return notes.map((note) => t(note.key, note.params));
}

/** What the primary action's second press deletes, while `count` data folders are marked. */
export function stagedDeletesNote(count: number, t: ListTranslate): string {
  return count === 1
    ? t("modal.data_folder.apply_confirm_delete_one")
    : t("modal.data_folder.apply_confirm_delete", { count });
}

/**
 * The gate for the first data folder of the list.
 * - `switching`: the primary action opens a data folder other than the one
 *   in use. Edits that leave it open need no check.
 * - `status`: the first folder's status; `null` while its check runs.
 * - `folder`: the folder the choice opens, as its card shows it
 *   (`landedFolderShown`), which the notes name.
 * - `mayWait`: a data folder is in use and stays if this one is away, since
 *   its row is as saved: a launch opens it once it is back.
 * - `phoneDefault`: the choice is a phone's Default. It reads as empty until
 *   the person confirms Documents, also when it holds a data folder.
 */
export function dataFolderGate(args: {
  switching: boolean;
  status: DataFolderStatus | null;
  folder: string | null;
  mayWait?: boolean;
  phoneDefault?: boolean;
  primaryAction?: DataFolderPrimaryAction;
}): DataFolderChoiceGate {
  const { switching, status, folder, primaryAction = "continue" } = args;
  if (!switching) return DATA_FOLDER_CHOICE_GATE_IDLE;
  // A check still running: no attention yet, and the action waits.
  if (!status) return { blocksPrimary: true, attention: false };
  const notes = CREATE_NOTES[primaryAction];
  if (isAway(status.state) && args.mayWait) {
    return noted("modal.data_folder.apply_confirm_note.away", folder);
  }
  if (status.state !== "ok") return blocked(`folder_list.status.${status.state}`);
  switch (status.content) {
    case "deleting":
      return blocked("modal.data_folder_setup.error_deleting");
    case "unrecognized":
      return blocked("modal.data_folder_setup.error_unrecognized");
    case "unreadable":
      return blocked("modal.data_folder_setup.error_io");
    case "empty":
      if (args.phoneDefault) return noted(notes.phoneDefault, folder);
      return noted(status.lands?.newFolder ? notes.newFolder : notes.inFolder, folder);
    default:
      return primaryAction === "apply" && dataFolderVolumeWarning(status)
        ? noted("modal.data_folder.apply_confirm_note.open", folder)
        : DATA_FOLDER_CHOICE_GATE_IDLE;
  }
}
