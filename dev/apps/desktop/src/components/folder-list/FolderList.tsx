import type { ReactNode } from "react";
import {
  deviceName,
  folderShownName,
  rowLabel,
  type Choice,
  type DeviceGroups,
  type FolderListPolicy,
  type FolderRow,
  type FolderState,
  type HereDevice,
  type LandsAt,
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
import { Icon } from "@/components/icons";
import { useCopyPath } from "@/components/CopyPathButton";
import { useRevealFolder } from "@/components/RevealPathButton";
import { Button, Collapse, rowMenuEvents, type DropdownMenuItem } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { DeviceHeading } from "./DeviceName";
import { FolderGrip, GripRoom, rowDragStyle, useRowDrag } from "./FolderGrip";
import {
  ListBadge,
  LOOSE_CARD_CLASS,
  PlaceMark,
  RowConfirm,
  RowMenu,
  RowText,
  rowCardClass,
  rowInsetClass,
} from "./parts";
import { OtherDevices } from "./OtherDevices";
import { PositionEditor, RowEditor } from "./RowEditor";

/** A choice that is not a folder the person added. */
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
  /**
   * The window needs a folder from this list on this device, and the list
   * gives none: its choices wear attention, and this line says why.
   */
  missing?: string | null;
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
  /** Inline panel rendered inside a choice's card (in a `Collapse`). */
  renderChoicePanel?: (choice: Choice<F>) => ReactNode;
  /** Called when a row's own inline panel (Edit, or the question of its removal) opens. */
  onRowPanelOpen?: () => void;
  /** Where the folder picker starts. */
  pickStart?: string | null;
  pickFolder: (start: string | null) => Promise<string | null>;
  onChange: (groups: DeviceGroups<F>) => void;
}

/**
 * The current device's group of one list, as the order Upriv follows: it
 * uses the first folder that works, from the top down. Each choice shows its
 * place, and Use always puts it first. Its grip drags it to another place, and
 * Edit in its ⋯ menu opens its fields under it: its place, and a row's name and
 * path. The menu also removes a row, and the question it may ask opens there.
 * A card moved by its grip or Use always stays on screen.
 * Add folder sits above the list, since a new folder goes first. A choice
 * the list does not hold yet waits below it. With another device in the
 * list, this device's group shows under This device with its name, and the
 * other devices below it.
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
    missing = null,
    markUnsaved = true,
    openChoicePanel = null,
    onRowPanelOpen,
    onChange,
  } = props;
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const reveal = useRevealFolder();
  const paths = useCopyPath();
  const locked = disabled || !here || lockedHint !== null;
  const editor = useFolderListEditor({
    policy,
    groups,
    saved,
    here,
    fixedFolders: props.fixedFolders,
    landsAt: props.landsAt,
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

  const drag = useRowDrag();
  const rowItems = (card: FolderListCard<F>, row: FolderRow): DropdownMenuItem[] => {
    const { held, blocked } = card;
    const location = reveal.locate(row.path);
    return [
      {
        id: "edit",
        label: t("folder_list.action.edit"),
        icon: <Icon name="pencil" size={16} />,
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
              icon: <Icon name="file-manager" size={16} />,
              onSelect: () => void reveal.open(location),
            },
          ]
        : []),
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
            icon: <Icon name="pencil" size={16} />,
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
            icon: <Icon name="remove" size={16} />,
            disabled: locked,
            onSelect: editor.unlist,
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-2.5">
      {props.session?.failed ? (
        <p role="alert" className="text-xs text-on-error-container">
          {t("folder_list.session_failed")}
        </p>
      ) : null}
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
      <div className="flex flex-wrap items-end justify-end gap-2">
        {here ? (
          <div className="min-w-0 flex-1 basis-48">
            <DeviceHeading
              device={{ id: here.id, system: here.system, kind: policy.kind, local: true }}
              name={deviceName(here.id, here.system, deviceRegistry, t)}
              withOthers={editor.showDevices}
              editable={!locked}
            />
          </div>
        ) : null}
        <Button
          variant="secondary"
          size="sm"
          className="shrink-0 gap-1.5"
          disabled={locked}
          onClick={() => editor.add("", true)}
        >
          <Icon name="add" size={16} />
          {t("folder_list.action.add")}
        </Button>
      </div>
      {editor.cards.length > 0 ? (
        <ol aria-label={label} className="grid gap-1.5">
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
                list={props}
              />
            ),
          )}
        </ol>
      ) : null}
      {unlisted ? (
        <div className={missing ? rowCardClass(false, true) : LOOSE_CARD_CLASS}>
          <div className="flex items-center gap-2">
            <GripRoom count={editor.count} />
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <PlaceMark place={null} />
              <RowText
                title={unlisted.title}
                description={t("folder_list.choice.not_listed")}
                folder={unlisted.folder}
              />
            </div>
            <Button variant="secondary" size="sm" disabled={locked} onClick={editor.list}>
              {t("folder_list.action.add_choice")}
            </Button>
          </div>
        </div>
      ) : null}
      {missing ? (
        <p className="text-xs leading-relaxed text-on-error-container" role="status">
          {missing}
        </p>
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
      {paths.toast}
    </div>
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
  return (
    <li className={LOOSE_CARD_CLASS}>
      <div className="flex items-center gap-2">
        <GripRoom count={count} />
        <div className="flex min-w-0 flex-1 items-center gap-2 opacity-60">
          <PlaceMark place={null} />
          <RowText
            title={rowLabel(row.name, place, t)}
            strikethrough
            badges={choosing ? null : <ListBadge kind="removing" />}
            description={choosing ? t("folder_list.row.removed") : undefined}
            folder={folderShownName(row.path) || t("folder_list.row.no_path")}
            fullFolder={row.path.trim()}
          />
        </div>
        <Button variant="ghost" size="sm" disabled={locked} onClick={() => onUndo(row)}>
          {t("folder_list.action.undo_remove")}
        </Button>
      </div>
    </li>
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
  list,
}: {
  drag: ReturnType<typeof useRowDrag>;
  card: FolderListCard<F>;
  /** What the list's caller says of a fixed choice. */
  option: FixedChoiceOption<F> | null;
  items: readonly DropdownMenuItem[];
  locked: boolean;
  editor: ReturnType<typeof useFolderListEditor<F>>;
  list: FolderListProps<F>;
}) {
  const { t } = useTranslation();
  const { choice, row, problem } = card;
  const position = drag.position(card.place, editor.count, (by) => editor.move(choice, by));
  const inset = rowInsetClass(editor.count);
  const { firstFooter, renderChoicePanel, usedBadge = "in_use", missing = null } = list;
  const title = row ? rowLabel(row.name, card.place, t) : (option?.title ?? String(choice));
  const shown = row ? folderShownName(row.path) : null;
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
  if (!card.first)
    menu.push({
      id: "use_always",
      icon: <Icon name="star" size={16} />,
      label: t("folder_list.action.use_always"),
      disabled: !card.canLead,
      description: card.waits ?? undefined,
      onSelect: () => {
        drag.follow(1);
        editor.lead(choice);
      },
    });
  const chooseLabel = t("folder_list.action.use_this_time");
  if (chosen) {
    menu.push({
      id: "not_this_time",
      label: t("folder_list.action.not_this_time"),
      icon: <Icon name="close" size={16} />,
      disabled: locked,
      onSelect: session.release,
    });
  } else if (offered) {
    menu.push({
      id: "use_this_time",
      label: chooseLabel,
      icon: <Icon name="check" size={16} />,
      disabled: !choose,
      description: refusal ?? undefined,
      onSelect: () => choose?.(),
    });
  }
  menu.push(...items, ...(list.choiceActions?.(choice) ?? []));
  const label = choose ? `${chooseLabel}: ${title}` : undefined;
  const hint = offered ? (refusal ?? chooseLabel) : undefined;
  const attention =
    problem !== null || missing !== null || (card.first && list.firstAttention === true);
  return (
    <li
      ref={drag.row(card.place)}
      style={rowDragStyle(drag, card.place)}
      {...rowMenuEvents}
      className={rowCardClass(selected, attention)}
    >
      <div className="flex items-center gap-2">
        <FolderGrip drag={drag} position={position} disabled={locked || card.blocked !== null} />
        <button
          type="button"
          disabled={!choose}
          onClick={choose}
          aria-pressed={selected}
          aria-label={label}
          title={hint}
          className="flex min-w-0 flex-1 items-center gap-2 text-left enabled:cursor-pointer"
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
            fullFolder={row?.path.trim()}
          >
            {problem ? (
              <span className="mt-1 block text-xs text-on-error-container" role="alert">
                {refusal}
              </span>
            ) : row ? (
              shown ? (
                list.renderStatus?.(row.path, row)
              ) : null
            ) : (
              option?.status
            )}
            {sessionHint ? (
              <span
                className="mt-1.5 block text-xs leading-relaxed text-on-surface-variant"
                role="status"
              >
                {sessionHint}
              </span>
            ) : null}
          </RowText>
        </button>
        {menu.length > 0 ? <RowMenu name={title} items={menu} /> : null}
      </div>
      {card.away || (card.first && list.firstCheckAgain && !problem) ? (
        <CheckAgain
          inset={inset}
          hint={card.away?.hint ?? null}
          disabled={list.disabled === true}
          onCheck={() => list.onCheckAgain?.(row?.path)}
        />
      ) : null}
      {card.first && firstFooter && !problem ? (
        <div className={[inset, "pt-2.5"].join(" ")}>{firstFooter}</div>
      ) : null}
      {footer ? <div className={[inset, "pt-2.5"].join(" ")}>{footer}</div> : null}
      {row ? (
        <RowPanels
          position={position}
          row={row}
          here={list.here}
          held={card.held}
          nameLocked={card.nameLocked}
          question={list.confirmRemove?.(row) ?? ""}
          editor={editor}
          pickStart={list.pickStart ?? null}
          pickFolder={list.pickFolder}
        />
      ) : (
        <Collapse open={editor.isEditing(choice) && position.count > 1}>
          <PositionEditor position={position} />
        </Collapse>
      )}
      {renderChoicePanel ? (
        <Collapse open={list.openChoicePanel === choice}>{renderChoicePanel(choice)}</Collapse>
      ) : null}
    </li>
  );
}

/** A folder that cannot be used now: what the person can do, and a look at it again. */
function CheckAgain({
  inset,
  hint,
  disabled,
  onCheck,
}: {
  inset: string;
  hint: I18nKey | null;
  disabled: boolean;
  onCheck: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={[inset, "flex flex-wrap items-center justify-end gap-2 pt-2"].join(" ")}>
      {hint ? (
        <p
          className="min-w-0 flex-1 basis-48 text-xs leading-relaxed text-on-surface-variant"
          role="status"
        >
          {t(hint)}
        </p>
      ) : null}
      <Button variant="secondary" size="sm" disabled={disabled} onClick={onCheck}>
        {t("folder_list.action.check_again")}
      </Button>
    </div>
  );
}

/** The panels of a row's own, under it: the question of its removal, and its fields. */
function RowPanels<F extends string>({
  row,
  here,
  position,
  held,
  nameLocked,
  question,
  editor,
  pickStart,
  pickFolder,
}: {
  row: FolderRow;
  here: HereDevice | null;
  position: FolderPosition;
  held: boolean;
  nameLocked: FolderListCard<F>["nameLocked"];
  question: string;
  editor: ReturnType<typeof useFolderListEditor<F>>;
  pickStart: string | null;
  pickFolder: FolderListProps<F>["pickFolder"];
}) {
  const { t } = useTranslation();
  return (
    <>
      <Collapse open={editor.isAsking(row.number)}>
        <RowConfirm
          question={question}
          confirmLabel={t("folder_list.action.remove")}
          onConfirm={() => editor.remove(row)}
          onCancel={editor.cancelRemove}
        />
      </Collapse>
      <Collapse open={editor.isEditing(row.number)}>
        <RowEditor
          position={position}
          name={row.name}
          nameHeld={nameLocked && t(`folder_list.name.${nameLocked}`)}
          path={row.path}
          system={here?.system}
          pickStart={row.path.trim() || pickStart}
          pickFolder={pickFolder}
          pathHeld={held ? t("folder_list.row.in_use") : null}
          onName={(name) => editor.rename(row, name)}
          onPath={(path) => editor.setPath(row, path)}
        />
      </Collapse>
    </>
  );
}
