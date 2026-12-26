/**
 * The primary action of Setup (Continue) and of the Data folder window
 * (Apply): what the first data folder of the list still needs before it may
 * run, read from that folder's status (`folder_status` of the data folder
 * list). Disk changes happen only on confirm, in one `data_folder_apply`.
 */

import type { I18nKey } from "../../i18n/catalog";
import { isAway, type DataFolderStatus } from "../folder-lists";

/** Continue (Setup) vs Apply (Data folder window). */
export type DataFolderConfirmAction = "continue" | "apply";

/** A note under the confirm step, with the folder it names. */
export interface DataFolderConfirmNote {
  key: I18nKey;
  params?: Record<string, string>;
}

export interface DataFolderChoiceGate {
  /** True while the primary action waits. */
  blocksPrimary: boolean;
  /** The first choice wears attention: it misses a step the person can take. */
  attention: boolean;
  /** Why its folder cannot be used, when it cannot. It brings Retry. */
  problem?: I18nKey;
  /** Notes listed under the confirm step while this choice applies. */
  confirmNotes?: readonly DataFolderConfirmNote[];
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
  },
  continue: {
    inFolder: "modal.data_folder_gate.continue_confirm_note.create",
    newFolder: "modal.data_folder_gate.continue_confirm_note.create_folder",
  },
} as const satisfies Record<DataFolderConfirmAction, Record<string, I18nKey>>;

function noted(key: I18nKey, folder: string | null): DataFolderChoiceGate {
  return {
    blocksPrimary: false,
    attention: false,
    confirmNotes: [{ key, params: { folder: folder ?? "" } }],
  };
}

/**
 * The gate for the first data folder of the list.
 * - `switching`: the primary action opens a data folder other than the one
 *   in use. Edits that leave it open need no check.
 * - `status`: the first folder's status; `null` while its check runs.
 * - `folder`: the folder the choice opens, as its card shows it
 *   (`landedFolderShown`), which the notes name.
 * - `startsOver`: the person said the data folder there is gone for good.
 * - `mayWait`: a data folder is in use and stays if this one is away, since
 *   its row is as saved: a launch opens it once it is back.
 */
export function dataFolderGate(args: {
  switching: boolean;
  status: DataFolderStatus | null;
  folder: string | null;
  startsOver?: boolean;
  mayWait?: boolean;
  primaryAction?: DataFolderConfirmAction;
}): DataFolderChoiceGate {
  const { switching, status, folder, primaryAction = "continue" } = args;
  if (!switching) return DATA_FOLDER_CHOICE_GATE_IDLE;
  // A check still running: no attention yet, and the action waits.
  if (!status) return { blocksPrimary: true, attention: false };
  const notes = CREATE_NOTES[primaryAction];
  if (status.state === "upriv_folder_gone" && args.startsOver) return noted(notes.inFolder, folder);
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
      return noted(status.lands?.newFolder ? notes.newFolder : notes.inFolder, folder);
    default:
      // Setup always opens one; Apply says so, since a change of order may.
      return primaryAction === "apply"
        ? noted("modal.data_folder.apply_confirm_note.open", folder)
        : DATA_FOLDER_CHOICE_GATE_IDLE;
  }
}
