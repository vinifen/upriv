import { StyleSheet, View } from "react-native";
import { shownPath } from "@/components/folder-list";
import { SwitchRow } from "@/components/settings";
import { Button, Skeleton, SkeletonBar } from "@/components/ui";
import { useBackupScopeOptions } from "@upriv/shared/react";
import { useBackupService } from "@/platform/services";
import { FieldLabel, RadioGroup } from "@/components/settings/settingsFields";
import type { VaultExportInclude } from "@upriv/shared";
import { PolicyRadioOption } from "@/components/settings";
import { useTranslation } from "@/i18n";
type Scope = VaultExportInclude["backups"];

/** The folder and the total on their way, two lines as tall as the text. */
function SummarySkeleton() {
  const { t } = useTranslation();
  return (
    <Skeleton label={t("modal.info.loading")}>
      {(["75%", "35%"] as const).map((width) => (
        <View key={width} style={styles.summaryLine}>
          <SkeletonBar width={width} />
        </View>
      ))}
    </Skeleton>
  );
}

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
  const { selected, toggle, refresh, option, details, labels, empty } = useBackupScopeOptions(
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
            description={details(value) ?? <SummarySkeleton />}
            footer={
              shown ? (
                <View style={{ gap: 8 }}>
                  {shown.partial ? (
                    <SwitchRow
                      label={t("backup.scope.partial")}
                      value={shown.partial.accepted}
                      onValueChange={toggle}
                    />
                  ) : null}
                  <Button variant="secondary" label={t("action.retry")} onPress={refresh} />
                </View>
              ) : undefined
            }
            onSelect={() => onChange(value)}
          />
        );
      })}
    </RadioGroup>
  );
}

const styles = StyleSheet.create({
  summaryLine: { height: 16, justifyContent: "center" },
});
