import { FolderSessionDraft } from "./useFolderSessionDraft";
import { useContext, useEffect, useState } from "react";
import {
  addOptional,
  addRow,
  awayHintKey,
  displayChoices,
  groupHere,
  hasOtherDevices,
  moveChoice,
  namedRow,
  nameNewRows,
  orderHere,
  putFirst,
  removeOptional,
  removeRow,
  renameRow,
  restoreRow,
  rowProblems,
  rowUnsaved,
  setRowPath,
  unlistedChoice,
  type Choice,
  type DeviceGroups,
  type FolderListPolicy,
  type FolderNameStatus,
  type FolderRow,
  type FolderState,
  type HereDevice,
  type LandsAt,
  type NameOf,
  type RowProblem,
} from "../domain";
import type { I18nKey } from "../i18n/catalog";

export interface UseFolderListEditorOptions<F extends string> {
  policy: FolderListPolicy<F>;
  /** The draft. */
  groups: DeviceGroups<F>;
  /** As loaded: a row loaded as it is keeps its path unchecked. */
  saved: DeviceGroups<F>;
  /** The current device; `null` while it has no ID, and its folders cannot change. */
  here: HereDevice | null;
  /** Folders of this device's fixed choices, which no row may repeat. */
  fixedFolders?: readonly string[];
  /** The folder a row's path opens, for the repeats (the data folder list's landing). */
  landsAt?: LandsAt;
  /** Nothing in this device's group changes now. */
  locked: boolean;
  /** No row can leave the list: a newer Upriv wrote it. */
  readOnly: boolean;
  /** What a row's folder can do now; `null` while that is not known, or not to be said. */
  rowState?: (row: FolderRow) => FolderState | null;
  /** What a row's folder says of its name. */
  nameOf?: NameOf;
  /** An open vault keeps the row in the list, with its path, until it closes. */
  rowInUse?: (row: FolderRow) => boolean;
  /** Why a row cannot be edited, moved, or removed now; `null` when it can. */
  rowEditBlocked?: (row: FolderRow) => string | null;
  /** A choice that cannot go first now (marked for deletion). */
  choiceDisabled?: (choice: Choice<F>) => boolean;
  /** A row whose removal asks first, and the question. */
  confirmRemove?: (row: FolderRow) => string | null;
  /** The caller shows a panel of its own in a card: the list's own closes. */
  otherPanelOpen: boolean;
  /** The list's own panel opens, so the caller's closes. */
  onPanelOpen?: () => void;
  onReorder?: (next: DeviceGroups<F>, restored: boolean) => void;
  onChange: (groups: DeviceGroups<F>, edit?: NeutralEdit) => void;
}

/**
 * An edit that leaves the folder of this session as it is: a new order, or a
 * row's name.
 */
export type NeutralEdit = "order" | "name";

/** One choice of this device, as its card shows it. */
export interface FolderListCard<F extends string> {
  choice: Choice<F>;
  /** The row it names, with the name its folder has; `null` for a fixed choice. */
  row: FolderRow | null;
  /** A saved row the draft took off: it goes with Save, and Undo brings it back. */
  removed: boolean;
  /** Its place in the order, from 1; `null` for a removed row. */
  place: number | null;
  first: boolean;
  last: boolean;
  /** Why core would refuse the row; `null` when it would not. */
  problem: RowProblem | null;
  /** The choice has unsaved fields or a different position. */
  unsaved: boolean;
  /** The row's folder is not the saved one: nothing uses it before Save. */
  newFolder: boolean;
  held: boolean;
  blocked: string | null;
  /** Why the name cannot change now; `null` when it can. */
  nameLocked: FolderNameStatus["locked"];
  /**
   * A saved row whose folder does not answer: its card offers to check it
   * again, with what else the person can do. `hint` is `null` for a row that
   * cannot leave the list. `null` for every other choice.
   */
  away: { hint: I18nKey | null } | null;
  /** Use always may put it first. */
  canLead: boolean;
  canSelect: boolean;
}

/** The list's own panel in a choice's card: its fields, or the question of a row's removal. */
interface CardPanel<F extends string> {
  kind: "edit" | "remove";
  choice: Choice<F>;
}

const NO_NAMES: NameOf = () => null;

/**
 * This device's group of one folder list as its cards show and edit it, the
 * same on desktop and phone. Every edit goes to the draft at once, and the
 * window's own Save, Apply, or Continue writes it.
 */
export function useFolderListEditor<F extends string>({
  policy,
  groups,
  saved,
  here,
  fixedFolders = [],
  landsAt,
  locked,
  readOnly,
  rowState,
  nameOf = NO_NAMES,
  rowInUse,
  rowEditBlocked,
  choiceDisabled,
  confirmRemove,
  otherPanelOpen,
  onPanelOpen,
  onReorder,
  onChange: update,
}: UseFolderListEditorOptions<F>) {
  const session = useContext(FolderSessionDraft);
  const onChange = (next: DeviceGroups<F>) => {
    if (policy.kind !== "data_folder" && session?.entries[policy.kind])
      session.stage(policy.kind, undefined);
    update(next);
  };
  const [panel, setPanel] = useState<CardPanel<F> | null>(null);
  const hereId = here?.id ?? null;
  const savedHere = hereId ? saved[hereId] : undefined;
  const group = here ? groupHere(groups, here, policy) : null;

  useEffect(() => {
    if (otherPanelOpen) setPanel(null);
  }, [otherPanelOpen]);

  useEffect(() => {
    if (!hereId || locked) return;
    const next = nameNewRows(groups, saved, hereId, nameOf, policy);
    if (next !== groups) update(next, "name");
  });

  const problems = group
    ? rowProblems(savedHere, group, policy, fixedFolders, landsAt)
    : new Map<number, RowProblem>();
  const order = group?.order ?? policy.fixed.filter((choice) => choice !== policy.optional);
  const savedOrder = orderHere(saved, hereId, policy);
  const sameChoices =
    savedOrder.length === order.length && order.every((choice) => savedOrder.includes(choice));
  const cards = displayChoices(savedHere, { order, rows: group?.rows ?? [] }).map(
    ({ choice, row, removed }): FolderListCard<F> => {
      const place = removed ? null : order.indexOf(choice) + 1;
      const edited = row !== null && rowUnsaved(savedHere, row);
      const blocked = row ? (rowEditBlocked?.(row) ?? null) : null;
      const problem = row && !removed ? (problems.get(row.number) ?? null) : null;
      const newFolder =
        row !== null &&
        row.path.trim() !== savedHere?.rows.find((old) => old.number === row.number)?.path.trim();
      const held = row !== null && (rowInUse?.(row) ?? false);
      const settled = row !== null && !removed && !newFolder && !problem && blocked === null;
      const state = settled ? (rowState?.(row) ?? null) : null;
      const hint = state && awayHintKey(state);
      const name = row && nameOf(row.path);
      return {
        choice,
        row: row && namedRow(row, name),
        removed,
        place,
        first: place === 1,
        last: place === order.length,
        problem,
        unsaved: place !== null && (edited || savedOrder[place - 1] !== choice),
        newFolder,
        held,
        blocked,
        nameLocked: name?.locked ?? null,
        away: hint && { hint: held || readOnly ? null : hint },
        canSelect: sameChoices && !removed && !edited,
        canLead: !locked && blocked === null && !(choiceDisabled?.(choice) ?? false),
      };
    },
  );

  const openPanel = (next: CardPanel<F>) => {
    setPanel(next);
    onPanelOpen?.();
  };
  const isOpen = (kind: CardPanel<F>["kind"], choice: Choice<F>) =>
    panel?.kind === kind && panel.choice === choice;
  const closePanelOf = (choice: Choice<F>) =>
    setPanel((current) => (current?.choice === choice ? null : current));

  const remove = (row: FolderRow) => {
    if (!hereId) return;
    closePanelOf(row.number);
    onChange(removeRow(groups, hereId, row.number, policy));
  };

  return {
    cards,
    /** How many choices have a place in the order. */
    count: order.length,
    /** The list's optional fixed choice while it is not in the order. */
    unlisted: unlistedChoice(order, policy),
    /** Another device has a group in the list, saved or in the draft. */
    showDevices: hasOtherDevices({ ...saved, ...groups }, hereId),
    isEditing: (choice: Choice<F>) => isOpen("edit", choice),
    isAsking: (choice: Choice<F>) => isOpen("remove", choice),
    toggleEdit: (choice: Choice<F>) => {
      if (isOpen("edit", choice)) setPanel(null);
      else openPanel({ kind: "edit", choice });
    },
    cancelRemove: () => setPanel(null),
    /** A new row, first in the order. `edit` opens its fields. */
    add: (path: string, edit: boolean) => {
      if (!here || locked) return;
      const added = addRow(groups, here, policy, path);
      onChange(added.groups);
      if (edit) openPanel({ kind: "edit", choice: added.number });
    },
    /** Use always. */
    lead: (choice: Choice<F>) => {
      if (here && !locked) onChange(putFirst(groups, here, choice, policy));
    },
    move: (choice: Choice<F>, by: number) => {
      if (!here || locked) return;
      const next = moveChoice(groups, here, choice, by, policy);
      if (next === groups) return;
      if (!onReorder) return update(next, "order");
      const moved = orderHere(next, hereId, policy);
      onReorder(
        next,
        moved.length === savedOrder.length && moved.every((c, i) => c === savedOrder[i]),
      );
      update(next, "order");
    },
    /** Remove from the list, asking first when the caller has a question for the row. */
    requestRemove: (row: FolderRow) => {
      if (confirmRemove?.(row)) openPanel({ kind: "remove", choice: row.number });
      else remove(row);
    },
    remove,
    restore: (row: FolderRow) => {
      if (hereId) onChange(restoreRow(groups, saved, hereId, row.number, policy));
    },
    rename: (row: FolderRow, name: string) => {
      if (!hereId) return;
      const status = nameOf(row.path);
      update(renameRow(groups, saved, hereId, row.number, name, policy, status), "name");
    },
    setPath: (row: FolderRow, path: string) => {
      if (hereId) onChange(setRowPath(groups, hereId, row.number, path, policy));
    },
    list: () => {
      if (here && !locked) onChange(addOptional(groups, here, policy));
    },
    unlist: () => {
      if (!here || locked || policy.optional === undefined) return;
      closePanelOf(policy.optional);
      onChange(removeOptional(groups, here, policy));
    },
  };
}
