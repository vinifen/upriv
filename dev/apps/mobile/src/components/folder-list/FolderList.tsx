import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import {
  deviceName,
  rowLabel,
  type Choice,
  type DeviceGroups,
  type FolderListPolicy,
  type FolderRow,
  type FolderState,
  type HereDevice,
  type NameOf,
  rowProblemText,
} from "@upriv/shared";
import {
  useDeviceRegistry,
  useFolderListEditor,
  type FolderListCard,
  type FolderListSession,
  type FolderPosition,
} from "@upriv/shared/react";
import { useRevealFolder } from "@/components/RevealPathButton";
import { Button, Collapse, type DropdownMenuItem } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation, type I18nKey } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { ConfirmFolder, useGrantMissing } from "./ConfirmFolder";
import { DeviceHeading } from "./DeviceName";
import { FolderGrip, GRIP_ROOM, GripRoom, rowDragStyle, useRowDrag } from "./FolderGrip";
import { OtherDevices } from "./OtherDevices";
import {
  CARD_PADDING,
  ListBadge,
  MARK_ROOM,
  PlaceMark,
  RowConfirm,
  RowMenu,
  RowText,
  looseCardStyle,
  rowCardStyle,
  UseAlwaysButton,
} from "./parts";
import { PositionEditor, RowEditor } from "./RowEditor";
import { shownPath } from "./shownPath";

/** A choice that is not a folder the person added. */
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
  /** Names the list for a screen reader. */
  label: string;
  policy: FolderListPolicy<F>;
  /** The draft. */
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
  /** A row's status line, by its path and row. */
  renderStatus?: (path: string, row: FolderRow) => ReactNode;
  /** What a row's folder can do now; `null` while that is not known, or not to be said. */
  rowState?: (row: FolderRow) => FolderState | null;
  /** What a row's folder says of its name. */
  nameOf?: NameOf;
  /** Check a row's folder again, or every folder when it takes none. */
  onCheckAgain?: (path?: string) => void;
  /** The first choice misses a step the caller checks (a data folder that does not answer). */
  firstAttention?: boolean;
  /** The first choice's problem may be gone by now, so its card offers Check again too. */
  firstCheckAgain?: boolean;
  /**
   * The step the first choice still needs, inside its card under its status,
   * so the card that wears attention holds what clears it.
   */
  firstFooter?: ReactNode;
  /** The saved choice Upriv uses now: it wears a badge. */
  used?: Choice<F> | null;
  /** The choice the draft leads to once saved, which wears the accent border; `used` when not given. */
  leads?: Choice<F> | null;
  /** What that badge says. */
  usedBadge?: "in_use" | "next_unlock";
  /** A row whose removal asks first, and the question. */
  confirmRemove?: (row: FolderRow) => string | null;
  /**
   * An open vault uses the row's folder: core keeps the row until that vault
   * closes, so its removal and its folder wait; its name can still change.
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
  /** Why Use always waits on a choice (a data folder being deleted); `null` when it does not. */
  choiceBlocked?: (choice: Choice<F>) => string | null;
  /** Extra badge rendered beside a choice's title. */
  choiceBadge?: (choice: Choice<F>) => ReactNode;
  /** Footer always shown inside a choice's card under its text (e.g. staged delete summary or progress). */
  choiceFooter?: (choice: Choice<F>) => ReactNode;
  /** The choice of this run of Upriv, which a press on a card makes. Absent where none can be made. */
  session?: FolderListSession<F>;
  /** Why a choice cannot be the one of this run, besides a path the rules refuse; `null` when it can. */
  chooseBlocked?: (choice: Choice<F>) => string | null;
  /** Extra ⋯ menu items for this device's choices, after the list's own. */
  choiceActions?: (choice: Choice<F>) => DropdownMenuItem[];
  /** Choice currently showing the caller's inline panel under its card (`null` when none). */
  openChoicePanel?: Choice<F> | null;
  /** Inline panel rendered inside a choice's card in a `Collapse`. */
  renderChoicePanel?: (choice: Choice<F>) => ReactNode;
  /** Called when a row's own inline panel (Edit, or the question of its removal) opens. */
  onRowPanelOpen?: () => void;
  /** Pick a folder on this phone: a storage-access grant, or `null` when cancelled. */
  pickFolder: (initial?: string) => Promise<string | null>;
  /** A picked folder that is a fixed choice's own folder puts that choice first. */
  pickedChoice?: (picked: string) => F | null;
  onChange: (groups: DeviceGroups<F>) => void;
}

/** Opens the storage picker on `initial`, then hands the folder picked to `apply`. */
type Pick = (apply: (picked: string) => void, initial?: string) => void;

/**
 * The phone's group of one list, as the order Upriv follows (desktop
 * `FolderList` parity): it uses the first folder that works, from the top
 * down. Each choice shows its place, and Use always puts it first. Its grip
 * drags it to another place, and Edit in its ⋯ menu opens its fields under
 * it: its place, and a row's name and folder. The menu also removes a row,
 * and the question it may ask opens there. A card that moves stays on
 * screen. Add folder sits above the list, since a
 * picked folder goes first. A choice the list does not hold yet waits below
 * it. This phone's folders are picked, never typed. With another device in
 * the list, this device's group shows under This device with its name, and
 * the other devices below it.
 */
export function FolderList<F extends string>(props: FolderListProps<F>) {
  const {
    label,
    policy,
    groups,
    saved,
    here,
    fixed,
    lockedHint = null,
    disabled = false,
    markUnsaved = true,
    openChoicePanel = null,
    onRowPanelOpen,
    pickFolder,
    pickedChoice,
    onChange,
  } = props;
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const { colors, typography } = useTheme();
  const reveal = useRevealFolder();
  const [pickError, setPickError] = useState<unknown>(null);
  const locked = disabled || !here || lockedHint !== null;
  const editor = useFolderListEditor({
    policy,
    groups,
    saved,
    here,
    locked,
    readOnly: lockedHint !== null,
    rowState: props.rowState,
    nameOf: props.nameOf,
    rowInUse: props.rowInUse,
    rowEditBlocked: props.rowEditBlocked,
    choiceBlocked: props.choiceBlocked,
    confirmRemove: props.confirmRemove,
    otherPanelOpen: openChoicePanel !== null,
    onPanelOpen: onRowPanelOpen,
    session: props.session,
    onChange,
  });
  const unlisted = fixed.find((option) => option.choice === editor.unlisted) ?? null;

  const pick: Pick = (apply, initial) => {
    setPickError(null);
    void pickFolder(initial)
      .then((picked) => {
        if (picked?.trim()) apply(picked.trim());
      })
      .catch((error: unknown) => setPickError(error));
  };

  /** A picked folder becomes a new first row, or puts the fixed choice it is first. */
  const add = () => {
    if (locked) return;
    pick((picked) => {
      const choice = pickedChoice?.(picked) ?? null;
      if (choice) editor.lead(choice);
      else editor.add(picked, false);
    });
  };

  const drag = useRowDrag();
  const rowItems = (card: FolderListCard<F>, row: FolderRow): DropdownMenuItem[] => {
    const { held, blocked } = card;
    const location = reveal.locate(row.path);
    return [
      {
        id: "edit",
        label: t("folder_list.action.edit"),
        icon: "pencil",
        disabled: locked || blocked !== null,
        description: blocked ?? undefined,
        checked: editor.isEditing(row.number),
        onSelect: () => editor.toggleEdit(row.number),
      },
      ...(location
        ? [
            {
              id: "open",
              label: t("action.open_folder"),
              icon: "file-manager" as const,
              onSelect: () => reveal.open(location),
            },
          ]
        : []),
      {
        id: "remove",
        label: t("folder_list.action.remove"),
        icon: "remove",
        more: true,
        disabled: locked || held || blocked !== null,
        description: blocked ?? (held ? t("folder_list.row.in_use") : undefined),
        onSelect: () => editor.requestRemove(row),
      },
    ];
  };

  const fixedItems = (card: FolderListCard<F>): DropdownMenuItem[] => [
    ...(editor.count > 1
      ? [
          {
            id: "edit",
            label: t("folder_list.action.edit"),
            icon: "pencil" as const,
            disabled: locked,
            checked: editor.isEditing(card.choice),
            onSelect: () => editor.toggleEdit(card.choice),
          },
        ]
      : []),
    ...(card.choice === policy.optional
      ? [
          {
            id: "stop_using",
            label: t("folder_list.action.stop_using"),
            icon: "remove" as const,
            disabled: locked,
            onSelect: editor.unlist,
          },
        ]
      : []),
  ];

  return (
    <View style={styles.list}>
      {props.session?.failed ? (
        <Text
          accessibilityRole="alert"
          style={[typography.caption, { color: colors.onErrorContainer }]}
        >
          {t("folder_list.session_failed")}
        </Text>
      ) : null}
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
          withOthers={editor.showDevices}
          editable={!locked}
        />
      ) : null}
      <Button
        label={t("folder_list.action.add")}
        size="sm"
        variant="secondary"
        icon="add"
        disabled={locked}
        onPress={add}
        style={styles.end}
      />
      {pickError ? (
        <Text
          accessibilityRole="alert"
          style={[typography.caption, { color: colors.onErrorContainer }]}
        >
          {t(mobileErrorI18nKey(pickError, "error.unexpected"))}
        </Text>
      ) : null}
      {editor.cards.length > 0 ? (
        <View accessibilityRole="list" accessibilityLabel={label} style={styles.choices}>
          {editor.cards.map((card) =>
            card.removed && card.row ? (
              <RemovedRow
                key={card.choice}
                row={card.row}
                place={card.place}
                count={editor.count}
                locked={locked}
                choosing={props.session !== undefined}
                onUndo={editor.restore}
              />
            ) : (
              <ChoiceCard
                drag={drag}
                key={card.choice}
                card={card}
                option={fixed.find((option) => option.choice === card.choice) ?? null}
                items={card.row ? rowItems(card, card.row) : fixedItems(card)}
                locked={locked}
                editor={editor}
                pick={pick}
                list={props}
              />
            ),
          )}
        </View>
      ) : null}
      {unlisted ? (
        <View style={[looseCardStyle(colors), styles.unlisted]}>
          <View style={styles.top}>
            <GripRoom count={editor.count} />
            <PlaceMark place={null} />
            <RowText
              title={unlisted.title}
              description={t("folder_list.choice.not_listed")}
              folder={unlisted.folder}
            />
          </View>
          <Button
            label={t("folder_list.action.add_choice")}
            size="sm"
            variant="secondary"
            disabled={locked}
            onPress={editor.list}
            style={styles.end}
          />
        </View>
      ) : null}
      {editor.showDevices ? (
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

/** A saved row the draft took off the list: Save drops it, Undo keeps it. */
function RemovedRow({
  row,
  place,
  count,
  locked,
  choosing,
  onUndo,
}: {
  row: FolderRow;
  /** The place it is saved with. */
  place: number;
  /** How many choices have a place: with one, no card has a grip. */
  count: number;
  locked: boolean;
  /** The list's other cards can be the choice of this run, so this one says why it cannot. */
  choosing: boolean;
  onUndo: (row: FolderRow) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <View style={looseCardStyle(colors)}>
      <View style={styles.top}>
        <GripRoom count={count} />
        <View style={[styles.choice, styles.fill, styles.dimmed]}>
          <PlaceMark place={null} />
          <RowText
            title={rowLabel(row.name, place, t)}
            strikethrough
            badges={choosing ? null : <ListBadge kind="removing" />}
            description={choosing ? t("folder_list.row.removed") : undefined}
            folder={shownPath(row.path) || t("folder_list.row.no_path")}
          />
        </View>
        <Button
          label={t("folder_list.action.undo_remove")}
          size="sm"
          variant="ghost"
          disabled={locked}
          onPress={() => onUndo(row)}
        />
      </View>
    </View>
  );
}

/** One choice of the order: what it is, how its folder is, and what it can do. */
function ChoiceCard<F extends string>({
  drag,
  card,
  option,
  items,
  locked,
  editor,
  pick,
  list,
}: {
  drag: ReturnType<typeof useRowDrag>;
  card: FolderListCard<F>;
  /** What the list's caller says of a fixed choice. */
  option: FixedChoiceOption<F> | null;
  items: readonly DropdownMenuItem[];
  locked: boolean;
  editor: ReturnType<typeof useFolderListEditor<F>>;
  pick: Pick;
  list: FolderListProps<F>;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { choice, row, problem } = card;
  const position = drag.position(card.place, editor.count, (by) => editor.move(choice, by));
  const inset = { paddingLeft: MARK_ROOM + (editor.count > 1 ? GRIP_ROOM : 0) };
  const { firstFooter, renderChoicePanel, usedBadge = "in_use" } = list;
  const confirmable = row !== null && !locked && !card.held && card.blocked === null;
  const [unconfirmed, setConfirmed] = useGrantMissing(confirmable ? row.path : null);
  const title = row ? rowLabel(row.name, card.place, t) : (option?.title ?? String(choice));
  const shown = row ? shownPath(row.path) : null;
  const used = list.used === choice && !card.newFolder;
  const { session } = list;
  const selected = (session?.pending ?? list.leads ?? list.used) === choice;
  const chosen = session?.chosen === choice;
  const sessionHint = chosen ? t("folder_list.session_only") : undefined;
  const offered = session !== undefined && !selected && !chosen && session.triedFirst !== choice;
  const refusal = problem
    ? rowProblemText(problem, list.policy.kind, t)
    : (card.waits ?? list.chooseBlocked?.(choice) ?? null);
  const choose = offered && !locked && refusal === null ? () => session.choose(choice) : undefined;
  const footer = list.choiceFooter?.(choice) ?? null;
  const menu: DropdownMenuItem[] = [];
  const chooseLabel = t("folder_list.action.use_this_time");
  if (chosen) {
    menu.push({
      id: "not_this_time",
      label: t("folder_list.action.not_this_time"),
      icon: "close",
      disabled: locked,
      onSelect: session.release,
    });
  } else if (offered) {
    menu.push({
      id: "use_this_time",
      label: chooseLabel,
      icon: "check",
      disabled: !choose,
      description: refusal ?? undefined,
      onSelect: () => choose?.(),
    });
  }
  menu.push(...items, ...(list.choiceActions?.(choice) ?? []));
  const label = choose ? `${chooseLabel}: ${title}` : undefined;
  const attention = problem !== null || (card.first && list.firstAttention === true);
  return (
    <View
      ref={drag.row(card.place)}
      collapsable={false}
      style={[
        rowCardStyle(colors, selected, attention, locked),
        rowDragStyle(drag, card.place, colors),
      ]}
    >
      <View style={styles.top}>
        <FolderGrip drag={drag} position={position} disabled={locked || card.blocked !== null} />
        <Pressable
          style={[styles.choice, styles.fill]}
          disabled={!choose}
          onPress={choose}
          accessibilityState={{ selected, disabled: !choose }}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={sessionHint}
        >
          <PlaceMark place={card.place} />
          <RowText
            title={title}
            badges={
              <>
                {used ? <ListBadge kind={usedBadge} /> : null}
                {session?.pending === choice || (list.markUnsaved !== false && card.unsaved) ? (
                  <ListBadge kind="unsaved" />
                ) : null}
                {list.choiceBadge?.(choice)}
              </>
            }
            description={option?.description}
            folder={row ? shown || t("folder_list.row.no_path") : option?.folder}
          >
            {problem ? (
              <Text
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.onErrorContainer }]}
              >
                {refusal}
              </Text>
            ) : row ? (
              shown ? (
                list.renderStatus?.(row.path, row)
              ) : null
            ) : (
              option?.status
            )}
            {sessionHint ? (
              <Text
                style={[
                  typography.caption,
                  { marginTop: spacing.xs, color: colors.onSurfaceVariant },
                ]}
              >
                {sessionHint}
              </Text>
            ) : null}
          </RowText>
        </Pressable>
        <UseAlwaysButton
          name={title}
          position={position}
          disabled={!card.canLead}
          reason={card.waits}
          onUse={() => {
            drag.follow(1);
            editor.lead(choice);
          }}
        />
        {menu.length > 0 ? <RowMenu name={title} items={menu} /> : null}
      </View>
      {!unconfirmed && (card.away || (card.first && list.firstCheckAgain && !problem)) ? (
        <CheckAgain
          inset={inset}
          hint={card.away?.hint ?? null}
          disabled={list.disabled === true}
          onCheck={() => list.onCheckAgain?.(row?.path)}
        />
      ) : null}
      {card.first && firstFooter && !problem ? (
        <View style={[inset, styles.under]}>{firstFooter}</View>
      ) : null}
      {footer ? <View style={styles.choiceFooter}>{footer}</View> : null}
      {row && unconfirmed ? (
        <ConfirmFolder
          key={row.path}
          path={row.path}
          pick={pick}
          accept={(path) => {
            setConfirmed();
            if (path === row.path) list.onCheckAgain?.(path);
            else editor.setPath(row, path);
          }}
        />
      ) : null}
      {row ? (
        <RowPanels
          position={position}
          row={row}
          held={card.held}
          nameLocked={card.nameLocked}
          question={list.confirmRemove?.(row) ?? ""}
          editor={editor}
          pick={pick}
        />
      ) : (
        <Collapse open={editor.isEditing(choice) && position.count > 1} reveal>
          <PositionEditor position={position} />
        </Collapse>
      )}
      {renderChoicePanel ? (
        <Collapse open={list.openChoicePanel === choice} reveal>
          {renderChoicePanel(choice)}
        </Collapse>
      ) : null}
    </View>
  );
}

/** A folder that cannot be used now: what the person can do, and a look at it again. */
function CheckAgain({
  inset,
  hint,
  disabled,
  onCheck,
}: {
  inset: { paddingLeft: number };
  hint: I18nKey | null;
  disabled: boolean;
  onCheck: () => void;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <View style={[inset, styles.under]}>
      {hint ? (
        <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>{t(hint)}</Text>
      ) : null}
      <Button
        label={t("folder_list.action.check_again")}
        size="sm"
        variant="secondary"
        disabled={disabled}
        onPress={onCheck}
        style={styles.end}
      />
    </View>
  );
}

/** The panels of a row's own, under it: the question of its removal, and its fields. */
function RowPanels<F extends string>({
  row,
  position,
  held,
  nameLocked,
  question,
  editor,
  pick,
}: {
  row: FolderRow;
  position: FolderPosition;
  held: boolean;
  nameLocked: FolderListCard<F>["nameLocked"];
  question: string;
  editor: ReturnType<typeof useFolderListEditor<F>>;
  pick: Pick;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Collapse open={editor.isAsking(row.number)} reveal>
        <RowConfirm
          question={question}
          confirmLabel={t("folder_list.action.remove")}
          onConfirm={() => editor.remove(row)}
          onCancel={editor.cancelRemove}
        />
      </Collapse>
      <Collapse open={editor.isEditing(row.number)} reveal>
        <RowEditor
          position={position}
          name={row.name}
          nameHeld={nameLocked && t(`folder_list.name.${nameLocked}`)}
          onName={(name) => editor.rename(row, name)}
          folder={{
            kind: "picked",
            path: row.path,
            held: held ? t("folder_list.row.in_use") : null,
            onPick: () => pick((picked) => editor.setPath(row, picked)),
          }}
        />
      </Collapse>
    </>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.md },
  choices: { gap: 6 },
  top: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  choice: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  fill: { flex: 1 },
  dimmed: { opacity: 0.6 },
  unlisted: { gap: spacing.sm },
  under: { paddingTop: CARD_PADDING, gap: spacing.sm },
  choiceFooter: { paddingTop: CARD_PADDING },
  end: { alignSelf: "flex-end" },
});
