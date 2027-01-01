import {
  choiceNameLabel,
  switchMessage,
  unchangedNameNotices,
  type ChoiceName,
  type FolderState,
  type ListTranslate,
  type UnchangedName,
} from "../folder-lists";
import type { AppDistribution, DataFolderSwitch } from "./types";

function sameChoice(a: ChoiceName, b: ChoiceName): boolean {
  if (a.kind === "row") return b.kind === "row" && a.number === b.number;
  return b.kind === "fixed" && a.choice === b.choice;
}

/**
 * The data folder used last time, when it may still be there: not the first
 * one, which the switch says did not answer.
 */
export function lastDataFolder({ last, skipped }: DataFolderSwitch): ChoiceName | null {
  if (!last || (skipped && sameChoice(last, skipped.choice))) return null;
  return last;
}

/**
 * What the notice of a switch says: the data folder open now, why the first
 * one is not, and the one used last time, which holds other vaults.
 */
export function dataFolderSwitchMessage(change: DataFolderSwitch, t: ListTranslate): string {
  const last = lastDataFolder(change);
  const parts = [switchMessage(change, t)];
  if (last)
    parts.push(t("folder_list.switch.data_folder_last", { last: choiceNameLabel(last, t) }));
  return parts.join(" ");
}

/** What the vault list says about the data folder in use, until the person closes it. */
export type DataFolderNotice =
  /** Another data folder opened than last time. */
  | { kind: "opened"; change: DataFolderSwitch }
  /** One that did not answer when Upriv opened is back. */
  | { kind: "returned"; choice: ChoiceName };

/** The data folder a notice offers to open now; `null` when it offers none. */
export function dataFolderNoticeOffer(notice: DataFolderNotice): ChoiceName | null {
  return notice.kind === "returned" ? notice.choice : lastDataFolder(notice.change);
}

export function dataFolderNoticeText(notice: DataFolderNotice, t: ListTranslate): string {
  return notice.kind === "returned"
    ? t("modal.data_folder.returned", { choice: choiceNameLabel(notice.choice, t) })
    : dataFolderSwitchMessage(notice.change, t);
}

/** The vaults that closed with a lost data folder; `null` when none did. */
export function sessionsEndedMessage(ended: readonly string[], t: ListTranslate): string | null {
  return ended.length > 0
    ? t("modal.data_folder_setup.sessions_ended", { names: ended.join(", ") })
    : null;
}

/** Why the Gate blocks with the data folder list. */
export type DataFolderSetupScreen =
  /** The list holds only Default, which has no data folder: Continue makes one there. */
  | { kind: "first_run"; distribution: AppDistribution }
  /**
   * The choice to open did not answer, at launch or once the data folder in
   * use was lost: a search looks for one that does.
   */
  | { kind: "choice_failed"; choice: ChoiceName; reason: FolderState }
  /**
   * The data folder answered and then did not open, and there is none to go
   * back to. No search: it would find the same one.
   */
  | { kind: "open_failed"; choice: ChoiceName };

/** What an opening has to say once its cover is gone. */
export interface DataFolderNews {
  /** The person's own change worked: the list was applied, or one was opened for this run. */
  done?: "applied" | "opened";
  /** The one that did not open, for which Upriv went back to the one before. */
  wentBackFrom?: ChoiceName;
  /** The vaults that ended with a lost data folder. */
  ended?: readonly string[];
  /** The folders that did not take the name typed for them. */
  unchangedNames?: readonly UnchangedName[];
}

/**
 * One opening of a data folder, under the cover with the icon: the launch, a
 * switch, or the resolve after the one in use was lost or deleted.
 */
export interface DataFolderOpening {
  /** Which opening of this run it is, from 0. */
  epoch: number;
  /** The data folder in use before is gone, so there is none to go back to. */
  lost: boolean;
  news: DataFolderNews;
}

export const LAUNCH_OPENING: DataFolderOpening = { epoch: 0, lost: false, news: {} };

/**
 * The toast of `news`; `null` when there is nothing to say. `opened` is the
 * data folder in use, as its list names it: `null` when none opened.
 */
export function dataFolderNewsToast(
  { done, wentBackFrom, ended = [], unchangedNames = [] }: DataFolderNews,
  opened: ChoiceName | null,
  t: ListTranslate,
): { message: string; durationMs?: number } | null {
  const rest = unchangedNameNotices(unchangedNames, t);
  const endedMessage = sessionsEndedMessage(ended, t);
  if (endedMessage) rest.unshift(endedMessage);
  if (opened && wentBackFrom) {
    rest.unshift(
      t("toast.data_folder_went_back", {
        folder: choiceNameLabel(wentBackFrom, t),
        last: choiceNameLabel(opened, t),
      }),
    );
  } else if (opened && done) {
    const message =
      done === "opened"
        ? t("folder_list.switch.data_folder_opened", { folder: choiceNameLabel(opened, t) })
        : t("toast.data_folder_applied");
    if (rest.length === 0) return { message };
    rest.unshift(message);
  }
  return rest.length > 0 ? { message: rest.join(" "), durationMs: 8000 } : null;
}
