import { StyleSheet, View } from "react-native";
import { DEVICE_TAG_CHARS, defaultDeviceName, ROW_NAME_MAX_CHARS } from "@upriv/shared";
import { useDeviceEditor, type DeviceEditorProps } from "@upriv/shared/react";
import { ThemedInput } from "@/components/settings/settingsFields";
import { Button, IconButton } from "@/components/ui";
import { Text, textRow } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

export type DeviceNameEdit = ReturnType<typeof useDeviceEditor>;

/**
 * A device's name being renamed, in the place it shows (desktop
 * `DeviceNameInput` parity): the device's default name and tag, the input,
 * one line on where the name shows, then Cancel and Save at the end. It
 * saves at once: the name belongs to the data folder, not to one list's
 * draft.
 */
export function DeviceNameInput({
  edit,
  device,
}: {
  edit: DeviceNameEdit;
  device: DeviceEditorProps;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const caption = [typography.caption, { color: colors.onSurfaceVariant }];
  const placeholder = defaultDeviceName(device.system, edit.number, t);
  const hint =
    t("folder_list.hint") +
    (edit.first
      ? " " +
        t(
          device.kind === "backup_folder"
            ? "folder_list.first_backup"
            : "folder_list.first_unlocked",
        )
      : "");
  return (
    <View style={styles.editor}>
      <Text style={caption}>
        {placeholder} · {device.id.slice(0, DEVICE_TAG_CHARS)}
      </Text>
      <ThemedInput
        autoFocus
        returnKeyType="done"
        onSubmitEditing={() => void edit.save()}
        accessibilityLabel={t("folder_list.rename")}
        placeholder={placeholder}
        value={edit.name}
        maxLength={ROW_NAME_MAX_CHARS}
        onChangeText={edit.change}
        editable={!edit.busy}
      />
      <Text style={caption}>{hint}</Text>
      {edit.failed ? (
        <Text
          accessibilityRole="alert"
          style={[typography.caption, { color: colors.onErrorContainer }]}
        >
          {t("folder_list.failed")}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <Button
          label={t("action.cancel")}
          size="sm"
          variant="ghost"
          disabled={edit.busy}
          onPress={edit.cancel}
        />
        <Button
          label={t("action.save")}
          size="sm"
          disabled={edit.busy}
          onPress={() => void edit.save()}
        />
      </View>
    </View>
  );
}

/**
 * This device's name above its list (desktop `DeviceHeading` parity). With
 * other devices in the list it is the "This device" heading; alone, one
 * compact line, shown only while the name can be edited. The pencil beside
 * it renames the device in place.
 */
export function DeviceHeading({
  device,
  name,
  withOthers,
  editable,
}: {
  device: DeviceEditorProps;
  name: string;
  /** Other devices are in the list: the heading shows whatever the pencil does. */
  withOthers: boolean;
  /** The list may change: a locked list offers no pencil. */
  editable: boolean;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const edit = useDeviceEditor(device);
  const canEdit = editable && Boolean(edit.canEdit);
  if (edit.editing && canEdit) return <DeviceNameInput edit={edit} device={device} />;
  if (!withOthers && !canEdit) return null;
  const pencil = canEdit ? (
    <IconButton label={t("folder_list.rename")} icon="pencil" size={16} onPress={edit.start} />
  ) : null;
  if (!withOthers)
    return (
      <View style={[styles.line, canEdit ? styles.pencilLine : null]}>
        <Text
          style={[typography.caption, styles.shrink, { color: colors.onSurfaceVariant }]}
          numberOfLines={1}
        >
          {t("folder_list.this_device_line", { name })}
        </Text>
        {pencil}
      </View>
    );
  return (
    <View style={styles.heading}>
      <Text style={[typography.caption, styles.overline, { color: colors.onSurfaceVariant }]}>
        {t("folder_list.this_device").toLocaleUpperCase()}
      </Text>
      <View style={[styles.line, canEdit ? styles.pencilLine : null]}>
        <Text
          style={[typography.body, styles.strong, styles.shrink, { color: colors.onSurface }]}
          numberOfLines={1}
        >
          {name}
        </Text>
        {pencil}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  editor: { gap: spacing.sm },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: spacing.sm,
  },
  heading: { gap: 2 },
  line: {
    ...textRow,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
  /** The pencil has 40 pt to touch, and the line stays as tall as its text. */
  pencilLine: { marginVertical: -10 },
  shrink: { flexShrink: 1 },
  overline: { fontWeight: "600", letterSpacing: 0.5 },
  strong: { fontWeight: "500" },
});
