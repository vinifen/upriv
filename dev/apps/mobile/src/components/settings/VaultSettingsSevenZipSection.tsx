import { StyleSheet, View } from "react-native";
import { COMPRESSION_PRESETS, type CompressionPreset, type VaultSettings } from "@upriv/shared";
import { Select } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { spacing } from "@/theme/tokens";
import { FieldHint, FieldLabel, SwitchRow } from "./settingsFields";

export function VaultSettingsSevenZipSection({
  settings,
  onChange,
  disabled = false,
  unencrypted = false,
}: {
  settings: VaultSettings["seven_zip"];
  onChange: (patch: Partial<VaultSettings["seven_zip"]>) => void;
  disabled?: boolean;
  /** The `.7z` has no password, so its names cannot be encrypted. */
  unencrypted?: boolean;
}) {
  const { t } = useTranslation();
  const preset = settings.compression;

  const setPreset = (compression: CompressionPreset) => {
    onChange({ compression });
  };

  return (
    <View style={styles.root}>
      <View style={styles.fieldGroup}>
        <FieldLabel disabled={disabled}>
          {t("modal.vault_settings.field.seven_zip.compression")}
        </FieldLabel>
        <FieldHint disabled={disabled}>
          {t("modal.vault_settings.field.seven_zip.compression_help")}
        </FieldHint>
        <Select
          value={preset}
          disabled={disabled}
          title={t("modal.vault_settings.field.seven_zip.compression")}
          accessibilityLabel={t("modal.vault_settings.field.seven_zip.compression")}
          options={COMPRESSION_PRESETS.map((value) => ({
            value,
            label: t(`modal.vault_settings.option.seven_zip.compression.${value}`),
          }))}
          onChange={setPreset}
        />
        <FieldHint disabled={disabled}>
          {t(`modal.vault_settings.option.seven_zip.compression.${preset}_desc`)}
        </FieldHint>
      </View>
      <SwitchRow
        label={t("modal.vault_settings.field.seven_zip.encrypt_file_names_label")}
        hint={t("modal.vault_settings.field.seven_zip.encrypt_file_names_help")}
        value={settings.encrypt_file_names}
        disabled={disabled || unencrypted}
        onValueChange={(encrypt_file_names) => onChange({ encrypt_file_names })}
      />
      {!disabled && !unencrypted && !settings.encrypt_file_names ? (
        <FieldHint>
          {t("modal.vault_settings.field.seven_zip.encrypt_file_names_off_warn")}
        </FieldHint>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
});
