import {
  choiceNameLabel,
  switchMessage,
  type ChoiceName,
  type ListTranslate,
} from "../folder-lists";
import type { DataFolderSwitch } from "./types";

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
