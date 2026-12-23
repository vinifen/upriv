import { ConfirmFolder } from "./ConfirmFolder";
import { DeviceHeading } from "./DeviceName";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  addRow,
  deleteRow,
  deviceName,
  displayFolderRows,
  hasOtherDevices,
  moveRow,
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
  type RowProblem,
  type Selection,
} from "@upriv/shared";
import { useDeviceRegistry } from "@upriv/shared/react";
import type { IconName } from "@/components/icons";
import { useRevealFolder } from "@/components/RevealPathButton";
import { Button, Collapse, MenuActionItem, MenuMoreOptions } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { OtherDevices } from "./OtherDevices";
import {
  ListBadge,
  RadioMark,
  ROW_INSET,
  RowConfirm,
  RowMenu,
  RowText,
  rowCardStyle,
} from "./parts";
import { problemKey } from "./problems";
import { RowEditor } from "./RowEditor";
import { shownPath } from "./shownPath";

/** One extra action shown in a choice's ⋯ menu on this device. */
export interface FolderChoiceAction {
  id: string;
  label: string;
  icon?: IconName;
  description?: string;
  danger?: boolean;
  disabled?: boolean;
  selected?: boolean;
  /** It waits under More options. */
  more?: boolean;
  onPress: () => void;
}

const choiceActionItem = (item: FolderChoiceAction) => (
  <MenuActionItem
    key={item.id}
    icon={item.icon}
    label={item.label}
    description={item.description}
    danger={item.danger}
    disabled={item.disabled}
    selected={item.selected}
    onPress={item.onPress}
  />
);

/** A choice a list always has, above its rows. */
export interface FixedChoiceOption<F extends string> {
  choice: F;
  title: string;
  description?: string;
  /** The folder it names, shown read-only as the Files app names it (desktop parity). */
  folder?: string | null;
  /** Its own status line. */
  status?: ReactNode;
}

export interface FolderListProps<F extends string> {
  /** Names the radio group for a screen reader. */
  label: string;
  policy: FolderListPolicy<F>;
  groups: DeviceGroups<F>;
  /** As loaded: a row loaded as it is keeps its path unchecked. */
  saved: DeviceGroups<F>;
  /** The current device; `null` while it has no ID, and its folders cannot change. */
  here: HereDevice | null;
  fixed: readonly FixedChoiceOption<F>[];
  /** Why this device's group cannot change now; `null` when it can. */
  lockedHint?: string | null;
  /** Nothing can change while the window's own work runs. */
  disabled?: boolean;
  renderStatus?: (path: string, row: FolderRow) => ReactNode;
  /** The selected choice misses a step the caller checks. */
  selectionAttention?: boolean;
  /**
   * The step the selected choice still needs, inside its card under its
   * status (a Retry, a data folder's replace choice), so the card that wears
   * attention holds what clears it.
   */
  selectedFooter?: ReactNode;
  /** The choice in use now: it wears a badge. */
  inUse?: Selection<F> | null;
  /** A row whose delete asks first, and the question. */
  confirmDelete?: (row: FolderRow) => string | null;
  /**
   * An open vault uses the row's folder: core keeps the row until that vault
   * closes, so its delete and its folder wait; its name can still change.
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
  choiceActions?: (choice: Selection<F>) => FolderChoiceAction[];
  /** Choice currently showing the caller's inline panel under its card (`null` when none). */
  openChoicePanel?: Selection<F> | null;
  /** Inline panel rendered inside a choice's card in a `Collapse`. */
  renderChoicePanel?: (choice: Selection<F>) => ReactNode;
  /** Called when a row's own inline panel (Edit or Delete from list) opens. */
  onRowPanelOpen?: () => void;
  /** Pick a folder on this phone: a storage-access grant, or `null` when cancelled. */
  pickFolder: (initial?: string) => Promise<string | null>;
  /** A picked folder that is a fixed choice's own folder selects that choice. */
  pickedChoice?: (picked: string) => F | null;
  onChange: (groups: DeviceGroups<F>) => void;
}

/**
 * The phone's group of one list (desktop `FolderList` parity): the list's
 * fixed choices on top, the rows below them in their priority order, and Add
 * folder on the right at the bottom, so a picked folder lands right above
 * it. A failing folder hands over down the rows, then to the fixed choices.
 * A tap on a row selects it; its ⋯ menu sits outside that part and only acts
 * on the row, whose editor and delete question open under it. This phone's
 * folders are picked, never typed. With another device in the list, this
 * device's group shows under This device with its name, and the other
 * devices below it.
 */
export function FolderList<F extends string>({
  label,
  policy,
  groups,
  saved,
  here,
  fixed,
  lockedHint = null,
  disabled = false,
  renderStatus,
  selectionAttention = false,
  selectedFooter = null,
  inUse = null,
  confirmDelete,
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
  pickFolder,
  pickedChoice,
  onChange,
}: FolderListProps<F>) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const { colors, typography } = useTheme();
  const reveal = useRevealFolder();
  const [pickError, setPickError] = useState<unknown>(null);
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
  const problems = group ? rowProblems(savedHere, group, policy) : new Map<number, RowProblem>();
  const showDevices = hasOtherDevices({ ...saved, ...groups }, hereId);

  const select = (selection: Selection<F>) => {
    if (!here || locked || choiceDisabled?.(selection)) return;
    onChange(selectHere(groups, here, policy, selection));
  };

  const pick = (apply: (picked: string) => void, initial?: string) => {
    setPickError(null);
    void pickFolder(initial)
      .then((picked) => {
        if (picked?.trim()) apply(picked.trim());
      })
      .catch((error: unknown) => setPickError(error));
  };

  /** A picked folder becomes a new selected row, or selects the fixed choice it is. */
  const add = () => {
    if (!here || locked) return;
    pick((picked) => {
      const choice = pickedChoice?.(picked) ?? null;
      if (choice) {
        select(choice);
        return;
      }
      onChange(addRow(groups, here, policy, picked).groups);
    });
  };

  const remove = (row: FolderRow) => {
    if (!hereId) return;
    setAsking(null);
    if (editing === row.number) setEditing(null);
    if (openChoicePanel === row.number) onRowPanelOpen?.();
    onChange(deleteRow(groups, hereId, row.number, policy, choiceDisabled));
  };

  const move = (row: FolderRow, by: -1 | 1) => {
    if (hereId) onChange(moveRow(groups, hereId, row.number, by, policy));
  };

  return (
    <View style={styles.list}>
      {!here ? (
        <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
          {t("folder_list.device_unknown")}
        </Text>
      ) : null}
      {lockedHint ? (
        <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>{lockedHint}</Text>
      ) : null}
      {here ? (
        <DeviceHeading
          device={{ id: here.id, system: here.system, kind: policy.kind, local: true }}
          name={deviceName(here.id, here.system, deviceRegistry, t)}
          withOthers={showDevices}
          editable={!locked}
        />
      ) : null}
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.choices}>
        {fixed.map((option) => {
          const checked = selected === option.choice;
          const radioLocked = locked || (choiceDisabled?.(option.choice) ?? false);
          const fixedActions = choiceActions?.(option.choice) ?? [];
          const extraFooter = choiceFooter?.(option.choice) ?? null;
          const radio = (
            <Pressable
              accessibilityRole="radio"
              accessibilityState={{ checked, disabled: radioLocked }}
              accessibilityLabel={option.title}
              disabled={radioLocked}
              onPress={() => select(option.choice)}
              style={fixedActions.length > 0 ? styles.choice : styles.fixedChoice}
            >
              <RadioMark checked={checked} />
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
            </Pressable>
          );
          return (
            <View
              key={option.choice}
              style={rowCardStyle(colors, checked, checked && selectionAttention, locked)}
            >
              {fixedActions.length > 0 ? (
                <View style={styles.top}>
                  {radio}
                  <RowMenu name={option.title}>
                    {fixedActions.filter((item) => !item.more).map(choiceActionItem)}
                    <MenuMoreOptions alone={fixedActions.every((item) => item.more)}>
                      {fixedActions.filter((item) => item.more).map(choiceActionItem)}
                    </MenuMoreOptions>
                  </RowMenu>
                </View>
              ) : (
                radio
              )}
              {checked && selectedFooter ? (
                <View style={[styles.inset, styles.selectedFooter]}>{selectedFooter}</View>
              ) : null}
              {extraFooter ? <View style={styles.choiceFooter}>{extraFooter}</View> : null}
              {renderChoicePanel ? (
                <Collapse open={openChoicePanel === option.choice}>
                  {renderChoicePanel(option.choice)}
                </Collapse>
              ) : null}
            </View>
          );
        })}
        {visibleRows.map(({ row, removed }) => {
          const name = rowLabel(row, t);
          const shown = shownPath(row.path);
          if (removed) {
            return (
              <View
                key={row.number}
                style={[rowCardStyle(colors, false, false, true), { borderStyle: "dashed" }]}
              >
                <View style={styles.top}>
                  <View style={styles.choice}>
                    <RadioMark checked={false} />
                    <RowText
                      title={name}
                      strikethrough
                      badges={<ListBadge kind="removing" />}
                      folder={shown || t("folder_list.row.no_path")}
                    />
                  </View>
                  {hereId ? (
                    <Button
                      label={t("folder_list.action.undo_remove")}
                      size="sm"
                      variant="ghost"
                      disabled={locked}
                      onPress={() =>
                        onChange(restoreRow(groups, saved, hereId, row.number, policy))
                      }
                    />
                  ) : null}
                </View>
              </View>
            );
          }
          const index = rows.findIndex((candidate) => candidate.number === row.number);
          const checked = selected === row.number;
          const radioLocked = locked || (choiceDisabled?.(row.number) ?? false);
          const problem = problems.get(row.number) ?? null;
          const held = rowInUse?.(row) ?? false;
          const blockedReason = rowEditBlocked?.(row) ?? null;
          const question = confirmDelete?.(row) ?? null;
          const location = reveal.locate(row.path);
          const rowActions = choiceActions?.(row.number) ?? [];
          const extraFooter = choiceFooter?.(row.number) ?? null;
          return (
            <View
              key={row.number}
              style={rowCardStyle(
                colors,
                checked,
                problem !== null || (checked && selectionAttention),
                locked,
              )}
            >
              <View style={styles.top}>
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked, disabled: radioLocked }}
                  accessibilityLabel={name}
                  disabled={radioLocked}
                  onPress={() => select(row.number)}
                  style={styles.choice}
                >
                  <RadioMark checked={checked} />
                  <RowText
                    title={name}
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
                  >
                    {problem ? (
                      <Text
                        accessibilityRole="alert"
                        style={[typography.caption, { color: colors.onErrorContainer }]}
                      >
                        {t(problemKey(problem))}
                      </Text>
                    ) : shown ? (
                      renderStatus?.(row.path, row)
                    ) : null}
                  </RowText>
                </Pressable>
                <RowMenu name={name}>
                  <MenuActionItem
                    icon="pencil"
                    label={t("folder_list.action.edit")}
                    description={blockedReason ?? undefined}
                    disabled={locked || blockedReason !== null}
                    selected={editing === row.number}
                    onPress={() => {
                      const next = editing === row.number ? null : row.number;
                      setEditing(next);
                      if (next !== null) {
                        setAsking(null);
                        onRowPanelOpen?.();
                      }
                    }}
                  />
                  {location ? (
                    <MenuActionItem
                      icon="file-manager"
                      label={t("action.open_folder")}
                      onPress={() => reveal.open(location)}
                    />
                  ) : null}
                  <MenuActionItem
                    icon="arrow-up"
                    label={t("folder_list.action.move_up")}
                    description={blockedReason ?? undefined}
                    disabled={locked || blockedReason !== null || index === 0}
                    onPress={() => move(row, -1)}
                  />
                  <MenuActionItem
                    icon="arrow-down"
                    label={t("folder_list.action.move_down")}
                    description={blockedReason ?? undefined}
                    disabled={locked || blockedReason !== null || index === rows.length - 1}
                    onPress={() => move(row, 1)}
                  />
                  {rowActions.filter((item) => !item.more).map(choiceActionItem)}
                  <MenuMoreOptions>
                    <MenuActionItem
                      icon="trash"
                      label={t("folder_list.action.delete")}
                      description={
                        blockedReason ?? (held ? t("folder_list.row.in_use") : undefined)
                      }
                      danger
                      disabled={locked || held || blockedReason !== null}
                      onPress={() => {
                        if (question) {
                          setAsking(row.number);
                          setEditing(null);
                          onRowPanelOpen?.();
                        } else {
                          remove(row);
                        }
                      }}
                    />
                    {rowActions.filter((item) => item.more).map(choiceActionItem)}
                  </MenuMoreOptions>
                </RowMenu>
              </View>
              {checked && selectedFooter && !problem ? (
                <View style={[styles.inset, styles.selectedFooter]}>{selectedFooter}</View>
              ) : null}
              {extraFooter ? <View style={styles.choiceFooter}>{extraFooter}</View> : null}
              <Collapse open={asking === row.number}>
                <View style={styles.inset}>
                  <RowConfirm
                    question={question ?? ""}
                    confirmLabel={t("folder_list.action.delete")}
                    onConfirm={() => remove(row)}
                    onCancel={() => setAsking(null)}
                  />
                </View>
              </Collapse>
              {hereId && !locked && !held && !blockedReason ? (
                <ConfirmFolder
                  key={row.path}
                  path={row.path}
                  pick={pick}
                  accept={(path) =>
                    onChange(updateRow(groups, hereId, row.number, { path }, policy))
                  }
                />
              ) : null}
              {hereId ? (
                <Collapse open={editing === row.number}>
                  <View style={styles.inset}>
                    <RowEditor
                      name={row.name}
                      onName={(rowName) =>
                        onChange(updateRow(groups, hereId, row.number, { name: rowName }, policy))
                      }
                      folder={{
                        kind: "picked",
                        path: row.path,
                        held: held ? t("folder_list.row.in_use") : null,
                        onPick: () =>
                          pick((picked) =>
                            onChange(
                              updateRow(groups, hereId, row.number, { path: picked }, policy),
                            ),
                          ),
                      }}
                    />
                  </View>
                </Collapse>
              ) : null}
              {renderChoicePanel ? (
                <Collapse open={openChoicePanel === row.number}>
                  {renderChoicePanel(row.number)}
                </Collapse>
              ) : null}
            </View>
          );
        })}
      </View>
      <Button
        label={t("folder_list.action.add")}
        size="sm"
        variant="secondary"
        icon="add"
        disabled={locked}
        onPress={add}
        style={styles.add}
      />
      {pickError ? (
        <Text
          accessibilityRole="alert"
          style={[typography.caption, { color: colors.onErrorContainer }]}
        >
          {t(mobileErrorI18nKey(pickError, "error.unexpected"))}
        </Text>
      ) : null}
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
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.md },
  choices: { gap: spacing.sm },
  top: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  choice: { flex: 1, flexDirection: "row", alignItems: "flex-start", gap: spacing.md },
  // In the card's column: as tall as its text, the footer under it.
  fixedChoice: { flexDirection: "row", alignItems: "flex-start", gap: spacing.md },
  inset: { paddingLeft: ROW_INSET },
  selectedFooter: { paddingTop: spacing.md, gap: spacing.sm },
  choiceFooter: { paddingTop: spacing.md },
  add: { alignSelf: "flex-end" },
});
