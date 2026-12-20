import { View, Text } from "react-native";
import { useTheme } from "@/theme";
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
  const {
    selected,
    missing,
    accepted,
    toggle,
    refresh,
    label,
    rows,
    details,
    labels,
    expanded,
    expand,
    empty,
    failed,
    canExpand,
  } = useBackupScopeOptions(
    useBackupService().preview,
    target,
    whole,
    scope,
    onChange,
    t,
    onBlocked,
  );
  return (
    <RadioGroup>
      <FieldLabel>{t("modal.backup.title")}</FieldLabel>
      {(["none", "in_use", "all"] as const).map((value) => (
        <PolicyRadioOption
          key={value}
          value={value}
          checked={selected === value}
          disabled={!!disabled || empty(value)}
          title={labels[value]}
          description={details(value)}
          footer={
            selected === value && value !== "none" && (failed || rows.length > 0) ? (
              <View style={{ gap: 8 }}>
                {missing || failed ? (
                  <>
                    {!failed && (
                      <SwitchRow
                        label={t("backup.scope.partial")}
                        value={accepted}
                        onValueChange={toggle}
                      />
                    )}
                    <Button variant="secondary" label={t("action.retry")} onPress={refresh} />
                  </>
                ) : null}
                {canExpand && (whole || value === "all") ? (
                  <Button variant="secondary" label={label} onPress={() => expand(!expanded)} />
                ) : null}
                {expanded ? (
                  <Text style={{ color: colors.onSurface }}>{rows.join("\n")}</Text>
                ) : null}
              </View>
            ) : undefined
          }
          onSelect={() => {
            onChange(value);
            expand(false);
          }}
        />
      ))}
    </RadioGroup>
  );
}
