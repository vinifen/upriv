import type { VaultSettingsLoad } from "@upriv/shared/react";
import { Button, ContentSkeleton } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

/** What a settings screen shows while it has no settings: that they load, or why they did not. */
export function VaultSettingsLoadView({ load }: { load: VaultSettingsLoad }) {
  const { t } = useTranslation();
  if (!load.timedOut && load.error === null) {
    return <ContentSkeleton label={t("modal.info.loading")} />;
  }
  return (
    <div className="py-10 text-center text-sm text-on-surface-variant">
      <p role="alert">{t(load.timedOut ? "loading.timed_out" : desktopErrorI18nKey(load.error))}</p>
      <div className="mt-4 flex justify-center">
        <Button variant="primary" size="md" onClick={load.retry}>
          {t("action.retry")}
        </Button>
      </div>
    </div>
  );
}
