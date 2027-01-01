import { useId, useState } from "react";
import {
  accountMarker,
  addOptional,
  appendRow,
  choiceLabel,
  deviceName,
  displayChoices,
  fixedChoiceLabel,
  folderShownName,
  isPhoneSystem,
  moveChoice,
  otherGroups,
  phoneFolderAddress,
  phoneFolderInput,
  putFirst,
  removeDeviceLine,
  removeGroup,
  removeOptional,
  removeRow,
  renameRow,
  restoreGroup,
  restoreRow,
  rowLabel,
  rowProblems,
  rowUnsaved,
  setRowPath,
  unlistedChoice,
  type Choice,
  type DeviceGroup,
  type DeviceGroups,
  type DeviceId,
  type FolderListPolicy,
  type FolderRow,
  type HereDevice,
  rowProblemText,
} from "@upriv/shared";
import { useDeviceEditor, useDeviceRegistry } from "@upriv/shared/react";
import { useCopyPath } from "@/components/CopyPathButton";
import { Icon } from "@/components/icons";
import {
  Button,
  Collapse,
  DisclosureChevron,
  rowMenuEvents,
  type DropdownMenuItem,
} from "@/components/ui";
import { useTranslation } from "@/i18n";
import { DeviceNameInput } from "./DeviceName";
import { FolderGrip, GripRoom, rowDragStyle, useRowDrag } from "./FolderGrip";
import { ListBadge, PlaceMark, RowMenu, RowText, UseAlwaysButton } from "./parts";
import { PositionEditor, RowEditor } from "./RowEditor";

/**
 * The other devices of a list, one collapsed card each, named by the device
 * and the first choice of its order. The card's ⋯ menu renames the device in
 * place and removes it. Opened, a device shows its choices in the order it
 * tries them, each with its grip and its ⋯ menu: Edit (its place, and a row's
 * name and path as text), and Copy path. A path is checked
 * against that device's own system. No status: only that device can check
 * its folders. A choice its list leaves out waits below them, with Add to the
 * list. A removed row, and a removed device, stay marked until Save, with
 * Undo; Remove device takes only this list's setting for it, and that device
 * keeps working with the list's own order.
 */
export function OtherDevices<F extends string>({
  policy,
  groups,
  saved,
  here,
  markUnsaved = true,
  onChange,
}: {
  policy: FolderListPolicy<F>;
  groups: DeviceGroups<F>;
  saved: DeviceGroups<F>;
  here: HereDevice | null;
  /** A row a save would write carries Not saved. */
  markUnsaved?: boolean;
  onChange: (groups: DeviceGroups<F>) => void;
}) {
  const { t } = useTranslation();
  const others = otherGroups(groups, saved, here?.id ?? null, useDeviceRegistry());
  const paths = useCopyPath();
  if (others.length === 0) return null;
  return (
    <section className="space-y-2 pt-2" aria-label={t("folder_list.other_devices")}>
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-on-surface-variant">
        {t("folder_list.other_devices")}
      </h4>
      {others.map(({ id, group, removed }) =>
        removed ? (
          <RemovedDevice
            key={id}
            id={id}
            group={group}
            policy={policy}
            onUndo={() => onChange(restoreGroup(groups, saved, id))}
          />
        ) : (
          <OtherDevice
            key={id}
            id={id}
            group={group}
            policy={policy}
            groups={groups}
            saved={saved}
            markUnsaved={markUnsaved}
            copyPath={paths.copyable}
            onCopyPath={(path) => void paths.copy(path)}
            onChange={onChange}
          />
        ),
      )}
      {paths.toast}
    </section>
  );
}

/** A choice's card inside another device's. */
const DEVICE_CARD_CLASS =
  "scroll-my-2 rounded-lg bg-surface-container-high px-2.5 py-2 transition-colors motion-reduce:transition-none";

/** A device Remove device marked: Save drops this list's setting for it, Undo keeps it. */
function RemovedDevice<F extends string>({
  id,
  group,
  policy,
  onUndo,
}: {
  id: DeviceId;
  group: DeviceGroup<F>;
  policy: FolderListPolicy<F>;
  onUndo: () => void;
}) {
  const { t } = useTranslation();
  const name = deviceName(id, group.system, useDeviceRegistry(), t);
  return (
    <div className="rounded-xl border border-dashed border-outline-variant bg-surface-container">
      <div className="flex items-center gap-2 px-3 py-2.5 sm:px-3.5">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-on-surface line-through">
          {name}
        </span>
        <ListBadge kind="removing" />
        <Button size="sm" variant="ghost" onClick={onUndo}>
          {t("folder_list.action.undo_remove")}
        </Button>
      </div>
      <p className="border-t border-dashed border-outline-variant px-3 py-2.5 text-xs leading-relaxed text-on-surface-variant sm:px-3.5">
        {removeDeviceLine(policy, name, t)}
      </p>
    </div>
  );
}

function OtherDevice<F extends string>({
  id,
  group,
  policy,
  groups,
  saved,
  markUnsaved,
  copyPath,
  onCopyPath,
  onChange,
}: {
  id: DeviceId;
  group: DeviceGroup<F>;
  policy: FolderListPolicy<F>;
  groups: DeviceGroups<F>;
  saved: DeviceGroups<F>;
  markUnsaved: boolean;
  copyPath: (path: string) => boolean;
  onCopyPath: (path: string) => void;
  onChange: (groups: DeviceGroups<F>) => void;
}) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Choice<F> | null>(null);
  const device = { id, system: group.system, kind: policy.kind };
  const rename = useDeviceEditor(device);
  const nameId = useId();
  const summaryId = useId();
  const bodyId = useId();
  const name = deviceName(id, group.system, deviceRegistry, t);
  const phone = isPhoneSystem(group.system);
  const visible = displayChoices(saved[id], group);
  const problems = rowProblems(saved[id], group, policy);
  const unlisted = unlistedChoice(group.order, policy);

  const deviceItems: DropdownMenuItem[] = [
    ...(rename.canEdit
      ? [
          {
            id: "rename",
            label: t("folder_list.rename"),
            icon: <Icon name="pencil" size={16} />,
            onSelect: rename.start,
          },
        ]
      : []),
    {
      id: "remove",
      label: t("folder_list.action.remove_device"),
      icon: <Icon name="remove" size={16} />,
      more: true,
      onSelect: () => {
        setEditing(null);
        onChange(removeGroup(groups, id));
      },
    },
  ];

  const drag = useRowDrag();
  const count = group.order.length;
  const lead = (choice: Choice<F>) => {
    drag.follow(1);
    onChange(putFirst(groups, device, choice, policy));
  };
  const editItem = (choice: Choice<F>): DropdownMenuItem => ({
    id: "edit",
    label: t("folder_list.action.edit"),
    icon: <Icon name="pencil" size={16} />,
    checked: editing === choice,
    onSelect: () => setEditing(editing === choice ? null : choice),
  });
  const fixedItems = (choice: Choice<F>): DropdownMenuItem[] => [
    ...(count > 1 ? [editItem(choice)] : []),
    ...(choice === policy.optional
      ? [
          {
            id: "stop_using",
            label: t("folder_list.action.stop_using"),
            icon: <Icon name="remove" size={16} />,
            onSelect: () => {
              if (editing === choice) setEditing(null);
              onChange(removeOptional(groups, device, policy));
            },
          },
        ]
      : []),
  ];

  const rowItems = (row: FolderRow): DropdownMenuItem[] => [
    editItem(row.number),
    // A phone's folder is a storage-access address no app can use as text.
    ...(!phone && copyPath(row.path)
      ? [
          {
            id: "copy_path",
            label: t("folder_list.action.copy_path"),
            icon: <Icon name="copy" size={16} />,
            more: true,
            onSelect: () => onCopyPath(row.path),
          },
        ]
      : []),
    {
      id: "remove",
      label: t("folder_list.action.remove"),
      icon: <Icon name="remove" size={16} />,
      more: true,
      onSelect: () => {
        if (editing === row.number) setEditing(null);
        onChange(removeRow(groups, id, row.number, policy));
      },
    },
  ];

  return (
    // A row that holds the save marks its device, collapsed or not.
    <div
      className={[
        "rounded-xl bg-surface-container transition-colors",
        open ? "" : "hover:bg-surface-container-high/80",
        problems.size > 0
          ? "border-2 border-[var(--vault-status-recovery)]"
          : "border border-outline-variant",
      ].join(" ")}
    >
      {rename.editing ? (
        <div className="px-3 py-2.5 sm:px-3.5">
          <DeviceNameInput edit={rename} device={device} />
        </div>
      ) : (
        <div {...rowMenuEvents} className="flex items-center gap-2 pr-3">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            aria-labelledby={nameId}
            aria-describedby={summaryId}
            onClick={() => setOpen((value) => !value)}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:px-3.5"
          >
            <DisclosureChevron open={open} size={16} className="text-on-surface-variant" />
            <span className="min-w-0 flex-1">
              <span id={nameId} className="block truncate text-sm font-medium text-on-surface">
                {name}
              </span>
              <span id={summaryId} className="block truncate text-xs text-on-surface-variant">
                {group.order.length > 0
                  ? t("folder_list.first_there", { choice: choiceLabel(group.order[0], group, t) })
                  : t("folder_list.empty_there")}
              </span>
            </span>
          </button>
          <RowMenu name={name} items={deviceItems} />
        </div>
      )}
      <Collapse open={open}>
        <div id={bodyId} className="border-t border-outline-variant px-3 pb-3 pt-3 sm:px-3.5">
          {visible.length === 0 ? (
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("folder_list.device_no_folders")}
            </p>
          ) : null}
          <ol className="space-y-1.5">
            {visible.map(({ choice, row, removed, place }) => {
              const position = drag.position(place, count, (by) =>
                onChange(moveChoice(groups, device, choice, by, policy)),
              );
              const badge =
                markUnsaved &&
                (saved[id]?.order[place - 1] !== choice || (row && rowUnsaved(saved[id], row))) ? (
                  <ListBadge kind="unsaved" />
                ) : null;
              if (!row) {
                const title = fixedChoiceLabel(String(choice), t);
                const items = fixedItems(choice);
                return (
                  <li
                    ref={drag.row(place)}
                    style={rowDragStyle(drag, place)}
                    {...rowMenuEvents}
                    key={choice}
                    className={DEVICE_CARD_CLASS}
                  >
                    <div className="flex items-center gap-2">
                      <FolderGrip drag={drag} position={position} />
                      <PlaceMark place={place} />
                      <RowText title={title} badges={badge} />
                      <UseAlwaysButton
                        name={title}
                        position={position}
                        onUse={() => lead(choice)}
                      />
                      {items.length > 0 ? <RowMenu name={title} items={items} /> : null}
                    </div>
                    <Collapse open={editing === choice && count > 1} reveal>
                      <PositionEditor position={position} />
                    </Collapse>
                  </li>
                );
              }
              if (removed)
                return (
                  <li
                    key={row.number}
                    className="flex items-center gap-2 rounded-lg border border-dashed border-outline-variant px-2.5 py-2"
                  >
                    <GripRoom count={count} />
                    <PlaceMark place={null} />
                    <RowText
                      title={rowLabel(row.name, place, t)}
                      strikethrough
                      badges={<ListBadge kind="removing" />}
                      folder={folderShownName(row.path) || t("folder_list.row.no_path")}
                      fullFolder={row.path.trim()}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onChange(restoreRow(groups, saved, id, row.number, policy))}
                    >
                      {t("folder_list.action.undo_remove")}
                    </Button>
                  </li>
                );
              const problem = problems.get(row.number) ?? null;
              const marker = accountMarker(group.system, row.path);
              const title = rowLabel(row.name, place, t);
              return (
                <li
                  ref={drag.row(place)}
                  style={rowDragStyle(drag, place)}
                  key={row.number}
                  {...rowMenuEvents}
                  className={[
                    DEVICE_CARD_CLASS,
                    problem ? "ring-2 ring-inset ring-[var(--vault-status-recovery)]" : "",
                  ].join(" ")}
                >
                  <div className="flex items-center gap-2">
                    <FolderGrip drag={drag} position={position} />
                    <PlaceMark place={place} />
                    <RowText
                      title={title}
                      badges={badge}
                      folder={folderShownName(row.path) || t("folder_list.row.no_path")}
                      fullFolder={row.path.trim()}
                    >
                      {marker ? (
                        <span className="block text-xs">
                          {t(
                            marker === "media" ? "folder_list.media_hint" : "folder_list.home_hint",
                          )}
                        </span>
                      ) : null}
                      {problem ? (
                        <span className="mt-1 block text-xs text-on-error-container" role="alert">
                          {rowProblemText(problem, policy.kind, t)}
                        </span>
                      ) : null}
                    </RowText>
                    <UseAlwaysButton name={title} position={position} onUse={() => lead(choice)} />
                    <RowMenu name={title} items={rowItems(row)} />
                  </div>
                  <Collapse open={editing === row.number} reveal>
                    <RowEditor
                      position={position}
                      name={row.name}
                      // The folder holds the name, and only a device that reaches it can change it.
                      nameHeld={
                        row.id ? t("folder_list.name.other_device", { device: name }) : null
                      }
                      path={phone ? phoneFolderInput(row.path) : row.path}
                      storedAs={phone ? row.path : undefined}
                      onName={(rowName) =>
                        onChange(renameRow(groups, saved, id, row.number, rowName, policy))
                      }
                      onPath={(path) =>
                        onChange(
                          setRowPath(
                            groups,
                            id,
                            row.number,
                            phone ? phoneFolderAddress(path) : path,
                            policy,
                          ),
                        )
                      }
                    />
                  </Collapse>
                </li>
              );
            })}
          </ol>
          {unlisted ? (
            <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-dashed border-outline-variant px-2.5 py-2">
              <GripRoom count={count} />
              <PlaceMark place={null} />
              <RowText
                title={fixedChoiceLabel(unlisted, t)}
                description={t("folder_list.choice.not_listed")}
              />
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onChange(addOptional(groups, device, policy))}
              >
                {t("folder_list.action.add_choice")}
              </Button>
            </div>
          ) : null}
          {phone ? (
            <p className="pt-2.5 text-xs leading-relaxed text-on-surface-variant">
              {t("folder_list.phone_typed_hint")}
            </p>
          ) : null}
          <div className="flex justify-end pt-3">
            <Button
              size="sm"
              variant="secondary"
              className="gap-1.5"
              onClick={() => {
                const added = appendRow(groups, id, policy, "");
                onChange(added.groups);
                setEditing(added.number);
              }}
            >
              <Icon name="add" size={16} />
              {t("folder_list.action.add")}
            </Button>
          </div>
        </div>
      </Collapse>
    </div>
  );
}
