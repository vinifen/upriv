import { View, Text } from "react-native";
import { useTheme } from "@/theme";
import { shownPath } from "@/components/folder-list";
import { SwitchRow } from "@/components/settings";
import { Button } from "@/components/ui";
import { useBackupScopeOptions } from "@upriv/shared/react";
import { useBackupService } from "@/platform/services";
import { FieldLabel, RadioGroup } from "@/components/settings/settingsFields";
import type { VaultExportInclude } from "@upriv/shared";
import { PolicyRadioOption } from "@/components/settings";
import { useTranslation } from "@/i18n";
type Scope = VaultExportInclude["backups"];

export function BackupScopeOptions({
  scope,
  disabled,
  onChange,
  onBlocked,
  whole = false,
  target,
}: {
  target: string | number | null;
  scope: Scope;
  disabled?: boolean;
  onBlocked: (blocked: boolean) => void;
  onChange: (scope: Scope) => void;
  whole?: boolean;
}) {
  const { t } = useTranslation();

  const { colors } = useTheme();
  const { selected, toggle, refresh, option, details, labels, expanded, expand, empty } =
    useBackupScopeOptions(
      useBackupService().preview,
      target,
      whole,
      scope,
      onChange,
      t,
      onBlocked,
      shownPath,
    );
  return (
    <RadioGroup>
      <FieldLabel>{t("modal.backup.title")}</FieldLabel>
      {(["none", "in_use", "all"] as const).map((value) => {
        const shown = option(value);
        return (
          <PolicyRadioOption
            key={value}
            value={value}
            checked={selected === value}
            disabled={!!disabled || empty(value)}
            attention={shown?.attention}
            title={labels[value]}
            description={details(value)}
            footer={
              shown && (shown.retry || shown.expandLabel) ? (
                <View style={{ gap: 8 }}>
                  {shown.partial ? (
                    <SwitchRow
                      label={t("backup.scope.partial")}
                      value={shown.partial.accepted}
                      onValueChange={toggle}
                    />
                  ) : null}
                  {shown.retry ? (
                    <Button variant="secondary" label={t("action.retry")} onPress={refresh} />
                  ) : null}
                  {shown.expandLabel ? (
                    <Button
                      variant="secondary"
                      label={shown.expandLabel}
                      onPress={() => expand(!expanded)}
                    />
                  ) : null}
                  {shown.lines ? (
                    <Text style={{ color: colors.onSurface }}>{shown.lines.join("\n")}</Text>
                  ) : null}
                </View>
              ) : undefined
            }
            onSelect={() => {
              onChange(value);
              expand(false);
            }}
          />
        );
      })}
    </RadioGroup>
  );
}
