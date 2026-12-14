/**
 * The primary action of Setup (Continue) and of the Data folder window
 * (Apply): what the data folder the list selects still needs before it may
 * run, read from that folder's status (`folder_status` of the data folder
 * list). Disk changes happen only on confirm, in one `data_folder_apply`.
 */

import type { I18nKey } from "../../i18n/catalog";
import type { DataFolderStatus } from "../folder-lists";

/** Continue (Setup) vs Apply (Data folder window). */
export type DataFolderConfirmAction = "continue" | "apply";

export interface DataFolderChoiceGate {
  /** True while the primary action waits. */
  blocksPrimary: boolean;
  /** The selected choice wears attention: it misses a step the person can take. */
  attention: boolean;
  /** Why the selected folder cannot be used, when it cannot. It brings Retry. */
  problem?: I18nKey;
  /** Notes listed under the confirm step while this choice applies. */
  confirmNotes?: readonly I18nKey[];
}

export const DATA_FOLDER_CHOICE_GATE_IDLE: DataFolderChoiceGate = {
  blocksPrimary: false,
  attention: false,
};

function blocked(problem: I18nKey): DataFolderChoiceGate {
  return { blocksPrimary: true, attention: true, problem };
}

/**
 * The gate for the folder the list selects.
 * - `switching`: the selection names a folder other than the one in use.
 *   Only list edits (names, order, other devices) need no check.
 * - `status`: that folder's status; `null` while its check runs.
 */
export function dataFolderGate(args: {
  switching: boolean;
  status: DataFolderStatus | null;
  primaryAction?: DataFolderConfirmAction;
}): DataFolderChoiceGate {
  const { switching, status, primaryAction = "continue" } = args;
  if (!switching) return DATA_FOLDER_CHOICE_GATE_IDLE;
  // A check still running: no attention yet, and the action waits.
  if (!status) return { blocksPrimary: true, attention: false };
  if (status.state !== "ok") return blocked(`folder_list.status.${status.state}`);
  switch (status.content) {
    case "deleting":
      return blocked("modal.data_folder_setup.error_deleting");
    case "unrecognized":
      return blocked("modal.data_folder_setup.error_unrecognized");
    case "unreadable":
      return blocked("modal.data_folder_setup.error_io");
    case "empty":
      return {
        blocksPrimary: false,
        attention: false,
        confirmNotes: [
          primaryAction === "apply"
            ? "modal.data_folder.apply_confirm_note.create"
            : "modal.data_folder_gate.continue_confirm_note.create",
        ],
      };
    default:
      return DATA_FOLDER_CHOICE_GATE_IDLE;
  }
}
