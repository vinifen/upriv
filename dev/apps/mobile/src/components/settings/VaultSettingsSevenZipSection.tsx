import { StyleSheet, View } from "react-native";
import {
  COMPRESSION_PRESETS,
  compressionPresetFromSevenZip,
  sevenZipPatchFromCompressionPreset,
  type CompressionPreset,
  type VaultSettingsConfig,
} from "@upriv/shared";
import { Select } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { spacing } from "@/theme/tokens";
import { FieldHint, FieldLabel, SwitchRow } from "./settingsFields";

export function VaultSettingsSevenZipSection({
  config,
  onChange,
  disabled = false,
}: {
  config: VaultSettingsConfig["seven_zip"];
  onChange: (patch: Partial<VaultSettingsConfig["seven_zip"]>) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const preset = compressionPresetFromSevenZip(config);

  const setPreset = (next: CompressionPreset) => {
    onChange(sevenZipPatchFromCompressionPreset(next));
  };

  return (
    <View style={styles.root}>
      <View style={styles.fieldGroup}>
        <FieldLabel disabled={disabled}>
          {t("modal.settings.field.seven_zip.compression")}
        </FieldLabel>
        <FieldHint disabled={disabled}>
          {t("modal.settings.field.seven_zip.compression_help")}
        </FieldHint>
        <Select
          value={preset}
          disabled={disabled}
          title={t("modal.settings.field.seven_zip.compression")}
          accessibilityLabel={t("modal.settings.field.seven_zip.compression")}
          options={COMPRESSION_PRESETS.map((value) => ({
            value,
            label: t(`modal.settings.option.seven_zip.compression.${value}`),
          }))}
          onChange={setPreset}
        />
        <FieldHint disabled={disabled}>
          {t(`modal.settings.option.seven_zip.compression.${preset}_desc`)}
        </FieldHint>
      </View>
      <SwitchRow
        label={t("modal.settings.field.seven_zip.encrypt_file_names_label")}
        hint={t("modal.settings.field.seven_zip.encrypt_file_names_help")}
        value={config.encrypt_file_names}
        disabled={disabled}
        onValueChange={(encrypt_file_names) => onChange({ encrypt_file_names })}
      />
      {!disabled && !config.encrypt_file_names ? (
        <FieldHint>{t("modal.settings.field.seven_zip.encrypt_file_names_off_warn")}</FieldHint>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
});
