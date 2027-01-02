import { View } from "react-native";
import type { VaultSettings } from "@upriv/shared";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { DeleteModeOptions } from "./DeleteModeChoice";
import { FieldHint, SwitchRow } from "./settingsFields";

/** The two `[security]` fields the section edits, in vault settings and in the create wizard. */
type PrivacySettings = Pick<VaultSettings["security"], "overwrite" | "hide_sizes">;

interface VaultSettingsPrivacySectionProps {
  settings: PrivacySettings;
  onChange: (patch: Partial<PrivacySettings>) => void;
  /** The vault stores plain text: the wipe of its folder at close gets its own line. */
  plaintext: boolean;
}

/**
 * What someone can learn from the disk: how this vault removes what it lets go
 * of (`[security] overwrite`), then Hide file sizes. Both change at any time:
 * the mode applies from the next delete, edit, or close, and Hide file sizes
 * from the next open.
 */
export function VaultSettingsPrivacySection({
  settings,
  onChange,
  plaintext,
}: VaultSettingsPrivacySectionProps) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  const overwriting = t("modal.vault_settings.field.overwrite.title");
  return (
    <View style={{ gap: spacing.sm }}>
      <Text
        accessibilityRole="header"
        style={[typography.body, { color: colors.onSurface, fontWeight: "500" }]}
      >
        {overwriting}
      </Text>
      <FieldHint>{t("modal.vault_settings.field.overwrite.intro")}</FieldHint>
      <DeleteModeOptions
        value={settings.overwrite}
        onChange={(overwrite) => onChange({ overwrite })}
        describes="setting"
        label={overwriting}
      />
      {plaintext ? (
        <FieldHint>{t("modal.vault_settings.field.overwrite.plain_note")}</FieldHint>
      ) : null}
      <FieldHint>{t("modal.vault_settings.field.overwrite.note")}</FieldHint>
      <SwitchRow
        label={t("modal.vault_settings.field.hide_sizes.title")}
        hint={t("modal.vault_settings.field.hide_sizes.description")}
        value={settings.hide_sizes}
        onValueChange={(hide_sizes) => onChange({ hide_sizes })}
      />
    </View>
  );
}
