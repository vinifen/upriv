import { DeviceHeading } from "./DeviceName";
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  NOTHING_SELECTED,
  addRow,
  deviceName,
  displayFolderRows,
  folderShownName,
  hasOtherDevices,
  moveRow,
  removeRow,
  restoreRow,
  rowLabel,
  rowProblems,
  rowUnsaved,
  selectHere,
  updateRow,
  type DeviceGroups,
  type FolderListPolicy,
  type FolderRow,
  type HereDevice,
  type LandsAt,
  type RowProblem,
  type Selection,
} from "@upriv/shared";
import { useDeviceRegistry } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { useCopyPath } from "@/components/CopyPathButton";
import { useRevealFolder } from "@/components/RevealPathButton";
import { Button, Collapse, type DropdownMenuItem } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { ListBadge, ROW_INSET_CLASS, RowConfirm, RowMenu, RowText, rowCardClass } from "./parts";
import { OtherDevices } from "./OtherDevices";
import { RowEditor } from "./RowEditor";

/** A choice a list always has, above its rows. */
export interface FixedChoiceOption<F extends string> {
  choice: F;
  title: string;
  description?: string;
  /** The folder it names, shown read-only (Default's folder, the data folder). */
  folder?: string | null;
  /** Its own status line. */
  status?: ReactNode;
}

export interface FolderListProps<F extends string> {
  /** Names the radio group for a screen reader. */
  label: string;
  policy: FolderListPolicy<F>;
  /** The draft. */
  groups: DeviceGroups<F>;
  /** As loaded: a row loaded as it is keeps its path unchecked. */
  saved: DeviceGroups<F>;
  /** The current device; `null` while it has no ID, and its folders cannot change. */
  here: HereDevice | null;
  fixed: readonly FixedChoiceOption<F>[];
  /** Folders of this device's fixed choices, which no row may repeat. */
  fixedFolders?: readonly string[];
  /** The folder a row's path opens, for the repeats (the data folder list's landing). */
  landsAt?: LandsAt;
  /** Why this device's group cannot change now; `null` when it can. */
  lockedHint?: string | null;
  /** Nothing can change while the window's own work runs, with no hint of its own. */
  disabled?: boolean;
  /** A row's status line, by its path and row. */
  renderStatus?: (path: string, row: FolderRow) => ReactNode;
  /** The selected choice misses a step the caller checks (a data folder that does not answer). */
  selectionAttention?: boolean;
  /**
   * The step the selected choice still needs, inside its card under its
   * status (a Retry, a data folder's replace choice), so the card that wears
   * attention holds what clears it.
   */
  selectedFooter?: ReactNode;
  /**
   * The window needs a folder from this list on this device, and the
   * selection gives none: the selected choice, or every choice while nothing
   * is selected, wears attention, and this line says why.
   */
  selectionMissing?: string | null;
  /** The choice in use now: it wears a badge. */
  inUse?: Selection<F> | null;
  /** A row whose removal asks first, and the question. */
  confirmRemove?: (row: FolderRow) => string | null;
  /**
   * An open vault uses the row's folder: core keeps the row until that vault
   * closes, so its removal and its path wait; its name can still change.
   */
  rowInUse?: (row: FolderRow) => boolean;
  /**
   * Why a row cannot be edited, moved, or removed from the list now (e.g.
   * marked for disk deletion); `null` when allowed.
   */
  rowEditBlocked?: (row: FolderRow) => string | null;
  /**
   * A row a save would write carries Not saved. Off where nothing is saved
   * yet (a vault being created).
   */
  markUnsaved?: boolean;
  /** Disables selecting a specific choice's radio (e.g. marked for deletion or deleting). */
  choiceDisabled?: (choice: Selection<F>) => boolean;
  /** Extra badge rendered beside a choice's title. */
  choiceBadge?: (choice: Selection<F>) => ReactNode;
  /** Footer always shown inside a choice's card under its text (e.g. staged delete summary or progress). */
  choiceFooter?: (choice: Selection<F>) => ReactNode;
  /** Extra ⋯ menu items for this device's choices (shown after a row's own, or in a ⋯ menu on fixed choices). */
  choiceActions?: (choice: Selection<F>) => DropdownMenuItem[];
  /** Choice currently showing the caller's inline panel under its card (`null` when none). */
  openChoicePanel?: Selection<F> | null;
  /** Inline panel rendered inside a choice's card (under `ROW_INSET_CLASS` in a `Collapse`). */
  renderChoicePanel?: (choice: Selection<F>) => ReactNode;
  /** Called when a row's own inline panel (Edit, or the question of its removal) opens. */
  onRowPanelOpen?: () => void;
  /** Where the folder picker starts. */
  pickStart?: string | null;
  pickFolder: (start: string | null) => Promise<string | null>;
  onChange: (groups: DeviceGroups<F>) => void;
}

const PROBLEM_KEYS: Record<RowProblem, I18nKey> = {
  empty: "folder_list.problem.empty",
  not_absolute: "folder_list.problem.not_absolute",
  reserved: "folder_list.problem.reserved",
  overlap: "folder_list.problem.overlap",
  duplicate: "folder_list.problem.duplicate",
};

export function problemKey(problem: RowProblem): I18nKey {
  return PROBLEM_KEYS[problem];
}

/**
 * The current device's group of one list: one radio group, the list's fixed
 * choices on top, the rows below them in their priority order, and Add
 * folder on the right at the bottom, so a new row opens right above it. A
 * failing folder hands over down the rows, then to the fixed choices. Each
 * row's radio part selects; its ⋯ menu sits outside the radio and only acts
 * on the row, whose editor and the question of its removal open under it.
 * With another device in the list, this device's group shows under This
 * device with its name, and the other devices below it.
 */
export function FolderList<F extends string>({
  label,
  policy,
  groups,
  saved,
  here,
  fixed,
  fixedFolders = [],
  landsAt,
  lockedHint = null,
  disabled = false,
  renderStatus,
  selectionAttention = false,
  selectedFooter = null,
  selectionMissing = null,
  inUse = null,
  confirmRemove,
  rowInUse,
  rowEditBlocked,
  markUnsaved = true,
  choiceDisabled,
  choiceBadge,
  choiceFooter,
  choiceActions,
  openChoicePanel = null,
  renderChoicePanel,
  onRowPanelOpen,
  pickStart = null,
  pickFolder,
  onChange,
}: FolderListProps<F>) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const radioName = useId();
  const reveal = useRevealFolder();
  const paths = useCopyPath();
  const [editing, setEditing] = useState<number | null>(null);
  const [asking, setAsking] = useState<number | null>(null);

  useEffect(() => {
    if (openChoicePanel !== null) {
      setEditing(null);
      setAsking(null);
    }
  }, [openChoicePanel]);
  const hereId = here?.id ?? null;
  const group = hereId ? groups[hereId] : undefined;
  const savedHere = hereId ? saved[hereId] : undefined;
  const rows = group?.rows ?? [];
  const visibleRows = displayFolderRows(savedHere?.rows ?? [], rows);
  const selected = group?.selected ?? policy.fallback;
  const locked = disabled || !here || lockedHint !== null;
  const problems = group
    ? rowProblems(savedHere, group, policy, fixedFolders, landsAt)
    : new Map<number, RowProblem>();
  const showDevices = hasOtherDevices({ ...saved, ...groups }, hereId);
  const missing = selectionMissing !== null;
  /**
   * A card's border: a row's own problem, which holds the save whether it is
   * selected or not, or the choice the window still needs.
   */
  const attention = (checked: boolean, problem: boolean) =>
    problem ||
    (checked && (selectionAttention || missing)) ||
    (missing && selected === NOTHING_SELECTED);

  const select = (selection: Selection<F>) => {
    if (!here || locked || choiceDisabled?.(selection)) return;
    onChange(selectHere(groups, here, policy, selection));
  };

  /** A new row joins the bottom, last in priority, selected and open on its path. */
  const add = () => {
    if (!here || locked) return;
    const added = addRow(groups, here, policy, "");
    onChange(added.groups);
    setAsking(null);
    onRowPanelOpen?.();
    setEditing(added.number);
  };

  const remove = (row: FolderRow) => {
    if (!hereId) return;
    setAsking(null);
    if (editing === row.number) setEditing(null);
    if (openChoicePanel === row.number) onRowPanelOpen?.();
    onChange(removeRow(groups, hereId, row.number, policy, choiceDisabled));
  };

  const move = (row: FolderRow, by: -1 | 1) => {
    if (hereId) onChange(moveRow(groups, hereId, row.number, by, policy));
  };

  const rowItems = (row: FolderRow, index: number): DropdownMenuItem[] => {
    const held = rowInUse?.(row) ?? false;
    const blockedReason = rowEditBlocked?.(row) ?? null;
    const location = reveal.locate(row.path);
    const question = confirmRemove?.(row) ?? null;
    return [
      {
        id: "edit",
        label: t("folder_list.action.edit"),
        icon: <Icon name="pencil" size={16} />,
        disabled: locked || blockedReason !== null,
        description: blockedReason ?? undefined,
        checked: editing === row.number,
        onSelect: () => {
          const next = editing === row.number ? null : row.number;
          setEditing(next);
          if (next !== null) {
            setAsking(null);
            onRowPanelOpen?.();
          }
        },
      },
      ...(location
        ? [
            {
              id: "open",
              label: t("action.open_folder"),
              icon: <Icon name="file-manager" size={16} />,
              onSelect: () => void reveal.open(location),
            },
          ]
        : []),
      {
        id: "up",
        label: t("folder_list.action.move_up"),
        icon: <Icon name="arrow-up" size={16} />,
        disabled: locked || blockedReason !== null || index === 0,
        description: blockedReason ?? undefined,
        onSelect: () => move(row, -1),
      },
      {
        id: "down",
        label: t("folder_list.action.move_down"),
        icon: <Icon name="arrow-down" size={16} />,
        disabled: locked || blockedReason !== null || index === rows.length - 1,
        description: blockedReason ?? undefined,
        onSelect: () => move(row, 1),
      },
      ...(paths.copyable(row.path)
        ? [
            {
              id: "copy_path",
              label: t("folder_list.action.copy_path"),
              icon: <Icon name="copy" size={16} />,
              more: true,
              onSelect: () => void paths.copy(row.path),
            },
          ]
        : []),
      {
        id: "remove",
        label: t("folder_list.action.remove"),
        icon: <Icon name="remove" size={16} />,
        more: true,
        disabled: locked || held || blockedReason !== null,
        description: blockedReason ?? (held ? t("folder_list.row.in_use") : undefined),
        onSelect: () => {
          if (question) {
            setAsking(row.number);
            setEditing(null);
            onRowPanelOpen?.();
          } else {
            remove(row);
          }
        },
      },
      ...(choiceActions?.(row.number) ?? []),
    ];
  };

  return (
    <div className="space-y-2.5">
      {!here ? (
        <p className="text-xs leading-relaxed text-on-surface-variant" role="status">
          {t("folder_list.device_unknown")}
        </p>
      ) : null}
      {lockedHint ? (
        <p className="text-xs leading-relaxed text-on-surface-variant" role="status">
          {lockedHint}
        </p>
      ) : null}
      {here ? (
        <DeviceHeading
          device={{ id: here.id, system: here.system, kind: policy.kind, local: true }}
          name={deviceName(here.id, here.system, deviceRegistry, t)}
          withOthers={showDevices}
          editable={!locked}
        />
      ) : null}
      <div role="radiogroup" aria-label={label} className="grid gap-2">
        {fixed.map((option) => {
          const checked = selected === option.choice;
          const radioLocked = locked || (choiceDisabled?.(option.choice) ?? false);
          const fixedItems = choiceActions?.(option.choice) ?? [];
          const extraFooter = choiceFooter?.(option.choice) ?? null;
          const radioLabel = (
            <label
              className={[
                "flex gap-2.5 sm:gap-3",
                fixedItems.length > 0 ? "min-w-0 flex-1" : "",
                radioLocked ? "cursor-not-allowed" : "cursor-pointer",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <input
                type="radio"
                name={radioName}
                checked={checked}
                disabled={radioLocked}
                onChange={() => select(option.choice)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <RowText
                title={option.title}
                badges={
                  <>
                    {inUse === option.choice ? <ListBadge kind="in_use" /> : null}
                    {policy.fallback === option.choice ? <ListBadge kind="default" /> : null}
                    {choiceBadge?.(option.choice)}
                  </>
                }
                description={option.description}
                folder={option.folder}
              >
                {option.status}
              </RowText>
            </label>
          );
          return (
            <div key={option.choice} className={rowCardClass(checked, attention(checked, false))}>
              {fixedItems.length > 0 ? (
                <div className="flex items-center gap-2">
                  {radioLabel}
                  <RowMenu name={option.title} items={fixedItems} />
                </div>
              ) : (
                radioLabel
              )}
              {checked && selectedFooter ? (
                <div className={[ROW_INSET_CLASS, "pt-3"].join(" ")}>{selectedFooter}</div>
              ) : null}
              {extraFooter ? (
                <div className={[ROW_INSET_CLASS, "pt-3"].join(" ")}>{extraFooter}</div>
              ) : null}
              {renderChoicePanel ? (
                <Collapse open={openChoicePanel === option.choice}>
                  <div className={ROW_INSET_CLASS}>{renderChoicePanel(option.choice)}</div>
                </Collapse>
              ) : null}
            </div>
          );
        })}
        {visibleRows.map(({ row, removed }) => {
          const shown = folderShownName(row.path);
          if (removed) {
            return (
              <div
                key={row.number}
                className="rounded-xl border border-dashed border-outline-variant bg-surface-container p-2.5 opacity-60 transition-colors sm:p-3"
              >
                <div className="flex items-center gap-2">
                  <div className="flex min-w-0 flex-1 gap-2.5 sm:gap-3">
                    <input
                      type="radio"
                      name={radioName}
                      checked={false}
                      disabled
                      readOnly
                      className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                    />
                    <RowText
                      title={rowLabel(row, t)}
                      strikethrough
                      badges={<ListBadge kind="removing" />}
                      folder={shown || t("folder_list.row.no_path")}
                      fullFolder={row.path.trim()}
                    />
                  </div>
                  {hereId ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={locked}
                      onClick={() =>
                        onChange(restoreRow(groups, saved, hereId, row.number, policy))
                      }
                    >
                      {t("folder_list.action.undo_remove")}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          }
          const index = rows.findIndex((candidate) => candidate.number === row.number);
          const checked = selected === row.number;
          const radioLocked = locked || (choiceDisabled?.(row.number) ?? false);
          const problem = problems.get(row.number) ?? null;
          const extraFooter = choiceFooter?.(row.number) ?? null;
          return (
            <div
              key={row.number}
              className={rowCardClass(checked, attention(checked, problem !== null))}
            >
              <div className="flex items-center gap-2">
                <label
                  className={[
                    "flex min-w-0 flex-1 gap-2.5 sm:gap-3",
                    radioLocked ? "cursor-not-allowed" : "cursor-pointer",
                  ].join(" ")}
                >
                  <input
                    type="radio"
                    name={radioName}
                    checked={checked}
                    disabled={radioLocked}
                    onChange={() => select(row.number)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                  />
                  <RowText
                    title={rowLabel(row, t)}
                    badges={
                      <>
                        {inUse === row.number ? <ListBadge kind="in_use" /> : null}
                        {markUnsaved && rowUnsaved(savedHere, row) ? (
                          <ListBadge kind="unsaved" />
                        ) : null}
                        {choiceBadge?.(row.number)}
                      </>
                    }
                    folder={shown || t("folder_list.row.no_path")}
                    fullFolder={row.path.trim()}
                  >
                    {problem ? (
                      <span className="mt-1 block text-xs text-on-error-container" role="alert">
                        {t(problemKey(problem))}
                      </span>
                    ) : shown ? (
                      renderStatus?.(row.path, row)
                    ) : null}
                  </RowText>
                </label>
                <RowMenu name={rowLabel(row, t)} items={rowItems(row, index)} />
              </div>
              {checked && selectedFooter && !problem ? (
                <div className={[ROW_INSET_CLASS, "pt-3"].join(" ")}>{selectedFooter}</div>
              ) : null}
              {extraFooter ? (
                <div className={[ROW_INSET_CLASS, "pt-3"].join(" ")}>{extraFooter}</div>
              ) : null}
              <Collapse open={asking === row.number}>
                <div className={ROW_INSET_CLASS}>
                  <RowConfirm
                    question={confirmRemove?.(row) ?? ""}
                    confirmLabel={t("folder_list.action.remove")}
                    onConfirm={() => remove(row)}
                    onCancel={() => setAsking(null)}
                  />
                </div>
              </Collapse>
              {hereId ? (
                <Collapse open={editing === row.number}>
                  <div className={ROW_INSET_CLASS}>
                    <RowEditor
                      name={row.name}
                      path={row.path}
                      system={here?.system}
                      pickStart={row.path.trim() || pickStart}
                      pickFolder={pickFolder}
                      pathHeld={rowInUse?.(row) ? t("folder_list.row.in_use") : null}
                      onName={(name) =>
                        onChange(updateRow(groups, hereId, row.number, { name }, policy))
                      }
                      onPath={(path) =>
                        onChange(updateRow(groups, hereId, row.number, { path }, policy))
                      }
                    />
                  </div>
                </Collapse>
              ) : null}
              {renderChoicePanel ? (
                <Collapse open={openChoicePanel === row.number}>
                  <div className={ROW_INSET_CLASS}>{renderChoicePanel(row.number)}</div>
                </Collapse>
              ) : null}
            </div>
          );
        })}
      </div>
      {selectionMissing ? (
        <p className="text-xs leading-relaxed text-on-error-container" role="status">
          {selectionMissing}
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button variant="secondary" size="sm" className="gap-1.5" disabled={locked} onClick={add}>
          <Icon name="add" size={16} />
          {t("folder_list.action.add")}
        </Button>
      </div>
      {showDevices ? (
        <OtherDevices
          policy={policy}
          groups={groups}
          saved={saved}
          here={here}
          markUnsaved={markUnsaved}
          onChange={onChange}
        />
      ) : null}
      {reveal.toast}
      {paths.toast}
    </div>
  );
}
