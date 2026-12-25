import { SettingsField } from "@/components/settings/vaultSettingsForm";
import { Button, SwitchRow } from "@/components/ui";
import { useBackupScopeOptions } from "@upriv/shared/react";
import { useBackupService } from "@/platform/services";
import { useId } from "react";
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
  const groupName = useId();
  const { selected, toggle, refresh, option, details, labels, expanded, expand, empty } =
    useBackupScopeOptions(useBackupService().preview, target, whole, scope, onChange, t, onBlocked);
  return (
    <SettingsField label={t("modal.backup.title")}>
      <div role="radiogroup" aria-label={t("modal.backup.title")} className="grid gap-2">
        {(["none", "in_use", "all"] as const).map((value) => {
          const shown = option(value);
          return (
            <PolicyRadioOption
              key={value}
              groupName={groupName}
              value={value}
              checked={selected === value}
              disabled={!!disabled || empty(value)}
              attention={shown?.attention}
              title={labels[value]}
              description={details(value)}
              footer={
                shown && (shown.retry || shown.expandLabel) ? (
                  <div className="grid gap-2">
                    {shown.partial ? (
                      <SwitchRow
                        label={t("backup.scope.partial")}
                        checked={shown.partial.accepted}
                        onChange={toggle}
                      />
                    ) : null}
                    {shown.retry ? (
                      <Button type="button" variant="secondary" onClick={refresh}>
                        {t("action.retry")}
                      </Button>
                    ) : null}
                    {shown.expandLabel ? (
                      <Button type="button" variant="ghost" onClick={() => expand(!expanded)}>
                        {shown.expandLabel}
                      </Button>
                    ) : null}
                    {shown.lines ? (
                      <p className="whitespace-pre-line break-all text-xs">
                        {shown.lines.join("\n")}
                      </p>
                    ) : null}
                  </div>
                ) : undefined
              }
              onSelect={() => {
                onChange(value);
                expand(false);
              }}
            />
          );
        })}
      </div>
    </SettingsField>
  );
}
