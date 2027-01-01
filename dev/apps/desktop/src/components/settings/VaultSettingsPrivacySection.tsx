import { useId } from "react";
import type { VaultSettings } from "@upriv/shared";
import { SwitchRow } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { DeleteModeOptions } from "./DeleteModeChoice";
import { SettingsFormGrid } from "./vaultSettingsForm";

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
  const overwriteId = useId();
  const lineClass = "text-xs leading-relaxed text-on-surface-variant";
  return (
    <SettingsFormGrid>
      <h3 id={overwriteId} className="text-sm font-medium text-on-surface">
        {t("modal.vault_settings.field.overwrite.title")}
      </h3>
      <p className={lineClass}>{t("modal.vault_settings.field.overwrite.intro")}</p>
      <DeleteModeOptions
        value={settings.overwrite}
        onChange={(overwrite) => onChange({ overwrite })}
        describes="setting"
        labelledBy={overwriteId}
      />
      {plaintext ? (
        <p className={lineClass}>{t("modal.vault_settings.field.overwrite.plain_note")}</p>
      ) : null}
      <p className={lineClass}>{t("modal.vault_settings.field.overwrite.note")}</p>
      <SwitchRow
        checked={settings.hide_sizes}
        onChange={(hide_sizes) => onChange({ hide_sizes })}
        label={t("modal.vault_settings.field.hide_sizes.title")}
        hint={t("modal.vault_settings.field.hide_sizes.description")}
      />
    </SettingsFormGrid>
  );
}
