import type { VaultSettingsConfig } from "@upriv/shared";
import { SwitchRow } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { DeleteModeOptions } from "./DeleteModeChoice";
import { SettingsFormGrid } from "./vaultSettingsForm";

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
  const lineClass = "text-xs leading-relaxed text-on-surface-variant";
  return (
    <SettingsFormGrid>
      <p className={lineClass}>{t("modal.settings.field.overwrite.intro")}</p>
      <DeleteModeOptions
        value={config.overwrite}
        onChange={(overwrite) => onChange({ overwrite })}
        describes="setting"
        name={{ label: t("modal.settings.section.overwriting") }}
      />
      {plaintext ? (
        <p className={lineClass}>{t("modal.settings.field.overwrite.plain_note")}</p>
      ) : null}
      <p className={lineClass}>{t("modal.settings.field.overwrite.note")}</p>
      <SwitchRow
        checked={config.hide_sizes}
        onChange={(hide_sizes) => onChange({ hide_sizes })}
        label={t("modal.settings.field.hide_sizes.title")}
        hint={t("modal.settings.field.hide_sizes.description")}
      />
    </SettingsFormGrid>
  );
}
