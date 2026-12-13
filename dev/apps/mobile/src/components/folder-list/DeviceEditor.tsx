import { DEVICE_TAG_CHARS, defaultDeviceName, ROW_NAME_MAX_CHARS } from "@upriv/shared";
import { useDeviceEditor, type DeviceEditorProps } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { Button } from "@/components/ui";
import { Text, View } from "react-native";
import { ThemedInput } from "@/components/settings/settingsFields";
import { useTheme } from "@/theme";

export function DeviceEditor(props: DeviceEditorProps) {
  const edit = useDeviceEditor(props);
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const caption = [typography.caption, { color: colors.onSurfaceVariant }];
  if (!edit.canEdit) return null;
  const placeholder = defaultDeviceName(props.system, edit.number, t);
  const title = t("folder_list.rename");
  const hint =
    t("folder_list.hint") +
    (edit.first
      ? " " + t(props.kind === "backup" ? "folder_list.first_backup" : "folder_list.first_unlocked")
      : "");
  if (!edit.editing) return <Button variant="secondary" onPress={edit.start} label={title} />;
  return (
    <View style={{ gap: 8 }}>
      <Text style={caption}>
        {placeholder} · {props.id.slice(0, DEVICE_TAG_CHARS)}
      </Text>
      <ThemedInput
        accessibilityLabel={title}
        placeholder={placeholder}
        value={edit.name}
        maxLength={ROW_NAME_MAX_CHARS}
        onChangeText={edit.change}
        editable={!edit.busy}
      />
      <Text style={caption}>{hint}</Text>
      {edit.failed ? (
        <Text accessibilityRole="alert" style={caption}>
          {t("folder_list.failed")}
        </Text>
      ) : null}
      <Button
        disabled={edit.busy}
        onPress={() => void edit.save()}
        label={t("modal.settings.save")}
      />
      <Button
        disabled={edit.busy}
        variant="secondary"
        onPress={edit.cancel}
        label={t("action.cancel")}
      />
    </View>
  );
}
