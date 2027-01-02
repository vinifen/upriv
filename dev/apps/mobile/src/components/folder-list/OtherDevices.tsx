import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import {
  accountMarker,
  addOptional,
  appendRow,
  choiceLabel,
  deviceName,
  displayChoices,
  fixedChoiceLabel,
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
import { useDeviceEditor, useDeviceRegistry, useToast } from "@upriv/shared/react";
import { Button, Collapse, DisclosureChevron, Toast, type DropdownMenuItem } from "@/components/ui";
import { Text, textRow } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { copyPlainText } from "@/lib/plainClipboard";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";
import { DeviceNameInput } from "./DeviceName";
import { FolderGrip, GripRoom, rowDragStyle, useRowDrag } from "./FolderGrip";
import {
  CARD_PADDING,
  ListBadge,
  ListOverline,
  PlaceMark,
  RowMenu,
  RowText,
  UseAlwaysButton,
} from "./parts";
import { PositionEditor, RowEditor } from "./RowEditor";
import { shownPath } from "./shownPath";

/**
 * The other devices of a list, one collapsed card each, named by the device
 * and the first choice of its order (desktop `OtherDevices` parity). The
 * card's ⋯ menu renames the device in place and removes it. Opened, a device
 * shows its choices in the order it tries them, each with its grip and its ⋯
 * menu: Edit (its place, and a row's name and path as text, checked against
 * that device's own system), and Copy path for a computer's folder. A choice its list leaves out waits below them, with
 * Add to the list. A removed row, and a removed device, stay marked until
 * Save, with Undo; Remove device takes only this list's setting for it, and
 * that device keeps working with the list's own order.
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
  const { toast, show, dismiss } = useToast();
  if (others.length === 0) return null;
  const copyPath = (value: string) => {
    const path = value.trim();
    show(copyPlainText(path) ? t("toast.path_copied", { path }) : t("toast.path_copy_failed"));
  };
  return (
    <View style={styles.section} accessibilityLabel={t("folder_list.other_devices")}>
      <ListOverline>{t("folder_list.other_devices")}</ListOverline>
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
            onCopyPath={copyPath}
            onChange={onChange}
          />
        ),
      )}
      <Toast toast={toast} onDismiss={dismiss} />
    </View>
  );
}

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
  const { colors, typography } = useTheme();
  const name = deviceName(id, group.system, useDeviceRegistry(), t);
  return (
    <View
      style={[
        styles.device,
        styles.removed,
        { backgroundColor: colors.surfaceContainer, borderColor: colors.outlineVariant },
      ]}
    >
      <View style={styles.removedHead}>
        <Text
          style={[
            typography.body,
            styles.strong,
            styles.strikethrough,
            styles.shrink,
            { color: colors.onSurface },
          ]}
          numberOfLines={1}
        >
          {name}
        </Text>
        <ListBadge kind="removing" />
        <Button
          label={t("folder_list.action.undo_remove")}
          onPress={onUndo}
          size="sm"
          variant="ghost"
          style={styles.footerEnd}
        />
      </View>
      <Text
        style={[
          typography.caption,
          styles.removedLine,
          { color: colors.onSurfaceVariant, borderTopColor: colors.outlineVariant },
        ]}
      >
        {removeDeviceLine(policy, name, t)}
      </Text>
    </View>
  );
}

function OtherDevice<F extends string>({
  id,
  group,
  policy,
  groups,
  saved,
  markUnsaved,
  onCopyPath,
  onChange,
}: {
  id: DeviceId;
  group: DeviceGroup<F>;
  policy: FolderListPolicy<F>;
  groups: DeviceGroups<F>;
  saved: DeviceGroups<F>;
  markUnsaved: boolean;
  onCopyPath: (path: string) => void;
  onChange: (groups: DeviceGroups<F>) => void;
}) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const { colors, typography } = useTheme();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Choice<F> | null>(null);
  const device = { id, system: group.system, kind: policy.kind };
  const rename = useDeviceEditor(device);
  const phone = isPhoneSystem(group.system);
  const visible = displayChoices(saved[id], group);
  const name = deviceName(id, group.system, deviceRegistry, t);
  const summary =
    group.order.length > 0
      ? t("folder_list.first_there", { choice: choiceLabel(group.order[0], group, t) })
      : t("folder_list.empty_there");
  const problems = rowProblems(saved[id], group, policy);
  const unlisted = unlistedChoice(group.order, policy);
  const divider = { borderTopColor: colors.outlineVariant };

  const deviceItems: DropdownMenuItem[] = [
    ...(rename.canEdit
      ? [
          {
            id: "rename",
            label: t("folder_list.rename"),
            icon: "pencil" as const,
            onSelect: rename.start,
          },
        ]
      : []),
    {
      id: "remove",
      label: t("folder_list.action.remove_device"),
      icon: "remove",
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
    icon: "pencil",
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
            icon: "remove" as const,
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
    ...(!phone && row.path.trim()
      ? [
          {
            id: "copy_path",
            label: t("folder_list.action.copy_path"),
            icon: "copy" as const,
            more: true,
            onSelect: () => onCopyPath(row.path),
          },
        ]
      : []),
    {
      id: "remove",
      label: t("folder_list.action.remove"),
      icon: "remove",
      more: true,
      onSelect: () => {
        if (editing === row.number) setEditing(null);
        onChange(removeRow(groups, id, row.number, policy));
      },
    },
  ];

  return (
    <View
      // A row that holds the save marks its device, collapsed or not.
      style={[
        styles.device,
        {
          backgroundColor: colors.surfaceContainer,
          borderWidth: problems.size > 0 ? 2 : 1,
          borderColor: problems.size > 0 ? colors.vaultStatusRecovery : colors.outlineVariant,
        },
      ]}
    >
      {rename.editing ? (
        <View style={styles.renaming}>
          <DeviceNameInput edit={rename} device={device} />
        </View>
      ) : (
        <View style={styles.deviceHead}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={name}
            accessibilityHint={summary}
            onPress={() => setOpen((value) => !value)}
            style={({ pressed }) => [
              styles.deviceHeader,
              { flex: 1 },
              pressed ? styles.pressed : null,
            ]}
          >
            <DisclosureChevron open={open} size={16} color={colors.onSurfaceVariant} />
            <View style={styles.deviceTitle}>
              <Text
                style={[typography.body, styles.strong, { color: colors.onSurface }]}
                numberOfLines={1}
              >
                {name}
              </Text>
              <Text
                style={[typography.caption, { color: colors.onSurfaceVariant }]}
                numberOfLines={1}
              >
                {summary}
              </Text>
            </View>
          </Pressable>
          <RowMenu name={name} items={deviceItems} />
        </View>
      )}
      <Collapse open={open}>
        <View style={[styles.deviceBody, divider]}>
          {visible.length > 0 ? (
            <View style={styles.rows}>
              {visible.map(({ choice, row, removed, place }) => {
                const position = drag.position(place, count, (by) =>
                  onChange(moveChoice(groups, device, choice, by, policy)),
                );
                const badge =
                  markUnsaved &&
                  (saved[id]?.order[place - 1] !== choice ||
                    (row && rowUnsaved(saved[id], row))) ? (
                    <ListBadge kind="unsaved" />
                  ) : null;
                if (!row) {
                  const title = fixedChoiceLabel(String(choice), t);
                  const items = fixedItems(choice);
                  return (
                    <View
                      ref={drag.row(place)}
                      collapsable={false}
                      key={choice}
                      style={[
                        styles.row,
                        { backgroundColor: colors.surfaceContainerHigh },
                        rowDragStyle(drag, place, colors),
                      ]}
                    >
                      <View style={styles.top}>
                        <FolderGrip drag={drag} position={position} />
                        <PlaceMark place={place} />
                        <RowText title={title} badges={badge} />
                        <UseAlwaysButton
                          name={title}
                          position={position}
                          onUse={() => lead(choice)}
                        />
                        {items.length > 0 ? <RowMenu name={title} items={items} /> : null}
                      </View>
                      <Collapse open={editing === choice && count > 1} reveal>
                        <PositionEditor position={position} />
                      </Collapse>
                    </View>
                  );
                }
                const restore = () => onChange(restoreRow(groups, saved, id, row.number, policy));
                if (removed)
                  return (
                    <View
                      key={row.number}
                      style={[
                        styles.row,
                        styles.removed,
                        styles.top,
                        { borderColor: colors.outlineVariant },
                      ]}
                    >
                      <GripRoom count={count} />
                      <PlaceMark place={null} />
                      <RowText
                        title={rowLabel(row.name, place, t)}
                        strikethrough
                        badges={<ListBadge kind="removing" />}
                        folder={shownPath(row.path) || t("folder_list.row.no_path")}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        onPress={restore}
                        label={t("folder_list.action.undo_remove")}
                      />
                    </View>
                  );
                const problem = problems.get(row.number) ?? null;
                const rowName = rowLabel(row.name, place, t);
                const shown = shownPath(row.path);
                return (
                  <View
                    ref={drag.row(place)}
                    collapsable={false}
                    key={row.number}
                    style={[
                      styles.row,
                      { backgroundColor: colors.surfaceContainerHigh },
                      rowDragStyle(drag, place, colors),
                      problem ? { borderWidth: 2, borderColor: colors.vaultStatusRecovery } : null,
                    ]}
                  >
                    <View style={styles.top}>
                      <FolderGrip drag={drag} position={position} />
                      <PlaceMark place={place} />
                      <RowText
                        title={rowName}
                        badges={badge}
                        folder={shown || t("folder_list.row.no_path")}
                      >
                        {accountMarker(group.system, row.path) ? (
                          <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
                            {t(
                              accountMarker(group.system, row.path) === "media"
                                ? "folder_list.media_hint"
                                : "folder_list.home_hint",
                            )}
                          </Text>
                        ) : null}
                        {problem ? (
                          <Text
                            accessibilityRole="alert"
                            style={[typography.caption, { color: colors.onErrorContainer }]}
                          >
                            {rowProblemText(problem, policy.kind, t)}
                          </Text>
                        ) : null}
                      </RowText>
                      <UseAlwaysButton
                        name={rowName}
                        position={position}
                        onUse={() => lead(choice)}
                      />
                      <RowMenu name={rowName} items={rowItems(row)} />
                    </View>
                    <Collapse open={editing === row.number} reveal>
                      <RowEditor
                        position={position}
                        name={row.name}
                        // The folder holds the name, and only a device that reaches it can change it.
                        nameHeld={
                          row.id ? t("folder_list.name.other_device", { device: name }) : null
                        }
                        onName={(value) =>
                          onChange(renameRow(groups, saved, id, row.number, value, policy))
                        }
                        folder={{
                          kind: "typed",
                          path: phone ? phoneFolderInput(row.path) : row.path,
                          storedAs: phone ? row.path : undefined,
                          onPath: (path) =>
                            onChange(
                              setRowPath(
                                groups,
                                id,
                                row.number,
                                phone ? phoneFolderAddress(path) : path,
                                policy,
                              ),
                            ),
                        }}
                      />
                    </Collapse>
                  </View>
                );
              })}
            </View>
          ) : (
            <Text style={[typography.caption, styles.empty, { color: colors.onSurfaceVariant }]}>
              {t("folder_list.device_no_folders")}
            </Text>
          )}
          {unlisted ? (
            <View
              style={[
                styles.row,
                styles.removed,
                styles.unlisted,
                { borderColor: colors.outlineVariant },
              ]}
            >
              <View style={styles.top}>
                <GripRoom count={count} />
                <PlaceMark place={null} />
                <RowText
                  title={fixedChoiceLabel(unlisted, t)}
                  description={t("folder_list.choice.not_listed")}
                />
              </View>
              <Button
                label={t("folder_list.action.add_choice")}
                size="sm"
                variant="secondary"
                onPress={() => onChange(addOptional(groups, device, policy))}
                style={styles.end}
              />
            </View>
          ) : null}
          {phone ? (
            <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
              {t("folder_list.phone_typed_hint")}
            </Text>
          ) : null}
          <View style={styles.footer}>
            <Button
              label={t("folder_list.action.add")}
              size="sm"
              variant="secondary"
              icon="add"
              onPress={() => {
                const added = appendRow(groups, id, policy, "");
                onChange(added.groups);
                setEditing(added.number);
              }}
              style={styles.footerEnd}
            />
          </View>
        </View>
      </Collapse>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: spacing.sm, marginTop: spacing.xs },
  device: { borderRadius: radii.md },
  deviceHead: { flexDirection: "row", alignItems: "center", paddingRight: spacing.md },
  renaming: { padding: spacing.md },
  removed: { borderWidth: 1, borderStyle: "dashed" },
  removedHead: {
    ...textRow,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  removedLine: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  strikethrough: { textDecorationLine: "line-through" },
  shrink: { flexShrink: 1 },
  deviceHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  pressed: { opacity: 0.85 },
  deviceTitle: { flex: 1, minWidth: 0, gap: 2 },
  strong: { fontWeight: "500" },
  deviceBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
  },
  rows: { gap: spacing.sm, paddingBottom: spacing.sm },
  empty: { paddingBottom: spacing.sm },
  // A row card inside the device's card.
  row: { borderRadius: radii.sm, padding: CARD_PADDING },
  top: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  unlisted: { gap: spacing.sm, marginBottom: spacing.sm },
  end: { alignSelf: "flex-end" },
  footer: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
  },
  footerEnd: { marginLeft: "auto" },
});
