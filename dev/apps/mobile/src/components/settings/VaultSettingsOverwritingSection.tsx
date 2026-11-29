import { View } from "react-native";
import type { VaultSettingsConfig } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { spacing } from "@/theme/tokens";
import { DeleteModeOptions } from "./DeleteModeChoice";
import { FieldHint, SwitchRow } from "./settingsFields";

interface VaultSettingsOverwritingSectionProps {
  config: VaultSettingsConfig["security"];
  onChange: (patch: Partial<VaultSettingsConfig["security"]>) => void;
  /** The vault stores plain text: the wipe of its folder at close gets its own line. */
  plaintext: boolean;
}

/**
 * How this vault removes what it lets go of (`[security] overwrite`), with
 * Hide file sizes below the note. Both change at any time: the mode applies
 * from the next delete, edit, or close, and Hide file sizes from the next open.
 */
export function VaultSettingsOverwritingSection({
  config,
  onChange,
  plaintext,
}: VaultSettingsOverwritingSectionProps) {
  const { t } = useTranslation();
  return (
    <View style={{ gap: spacing.sm }}>
      <FieldHint>{t("modal.settings.field.overwrite.intro")}</FieldHint>
      <DeleteModeOptions
        value={config.overwrite}
        onChange={(overwrite) => onChange({ overwrite })}
        describes="setting"
        label={t("modal.settings.section.overwriting")}
      />
      {plaintext ? <FieldHint>{t("modal.settings.field.overwrite.plain_note")}</FieldHint> : null}
      <FieldHint>{t("modal.settings.field.overwrite.note")}</FieldHint>
      <SwitchRow
        label={t("modal.settings.field.hide_sizes.title")}
        hint={t("modal.settings.field.hide_sizes.description")}
        value={config.hide_sizes}
        onValueChange={(hide_sizes) => onChange({ hide_sizes })}
      />
    </View>
  );
}
