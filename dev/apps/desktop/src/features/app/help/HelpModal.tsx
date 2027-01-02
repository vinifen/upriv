import { useEffect, useMemo, useState } from "react";
import type { I18nKey } from "@/i18n";
import { Modal, Toast } from "@/components/ui";
import { VaultSettingsSection, settingsControlClass } from "@/components/settings";
import { useTranslation } from "@/i18n";
import { APP_VERSION, getAppVersion, getSessionAppVersion } from "@/lib";
import { rpcOpenThirdPartyNotices } from "@/lib/rpc";
import { useDesktopEvent } from "@/lib/useDesktopEvent";
import type { AppDistribution } from "@upriv/shared";
import { useToast } from "@upriv/shared/react";
import {
  defaultOpenHelpSections,
  HELP_SECTION_BODY_KEYS,
  HELP_SECTIONS,
  helpSectionTitleKey,
  sectionMatchesQuery,
  UPRIV_REPOSITORY,
  type HelpSectionId,
} from "@upriv/shared";

interface HelpModalProps {
  open: boolean;
  onClose: () => void;
}

const DISTRIBUTION_LABEL_KEYS: Record<AppDistribution, I18nKey> = {
  portable: "modal.help.distribution.portable",
  installed: "modal.help.distribution.installed",
  dev: "modal.help.distribution.dev",
};

function distributionLabelKey(distribution: AppDistribution): I18nKey {
  return DISTRIBUTION_LABEL_KEYS[distribution] ?? "modal.help.distribution.portable";
}

function initialVersionLabel(): string {
  return getSessionAppVersion()?.version ?? APP_VERSION;
}

function initialDistribution(): AppDistribution | null {
  return getSessionAppVersion()?.distribution ?? null;
}

export function HelpModal({ open, onClose }: HelpModalProps) {
  const { t } = useTranslation();
  const { toast, show, dismiss } = useToast();
  const [query, setQuery] = useState("");
  const [openSections, setOpenSections] = useState<Set<HelpSectionId>>(defaultOpenHelpSections);
  const [appVersion, setAppVersion] = useState(initialVersionLabel);
  const [versionOffline, setVersionOffline] = useState(false);
  const [distribution, setDistribution] = useState<AppDistribution | null>(initialDistribution);

  const searching = query.trim().length > 0;

  const refreshVersion = () => {
    void getAppVersion().then((info) => {
      setAppVersion(info.version);
      setVersionOffline(Boolean(info.offline));
      setDistribution(info.distribution ?? null);
    });
  };

  useEffect(() => {
    if (!open) {
      setQuery("");
      setOpenSections(defaultOpenHelpSections());
      return;
    }
    refreshVersion();
  }, [open]);

  // If the modal stays open across a daemon reconnect, refresh footer labels.
  useDesktopEvent("daemon_ready", () => {
    if (open) refreshVersion();
  });

  const visibleSections = useMemo(
    () =>
      HELP_SECTIONS.filter((section) =>
        sectionMatchesQuery(section.id, query, (key) => t(key as I18nKey)),
      ),
    [query, t],
  );

  const toggleSection = (sectionId: HelpSectionId, next: boolean) => {
    setOpenSections((current) => {
      const updated = new Set(current);
      if (next) updated.add(sectionId);
      else updated.delete(sectionId);
      return updated;
    });
  };

  const openNotices = async () => {
    try {
      await rpcOpenThirdPartyNotices();
    } catch {
      show(t("modal.info.toast.third_party_notices_failed"));
    }
  };

  const versionCredit = (
    <>
      {distribution ? <>{t(distributionLabelKey(distribution))} · </> : null}
      {t(versionOffline ? "modal.help.app_version_offline" : "modal.help.app_version", {
        version: appVersion,
      })}{" "}
      · {t("app.credit_author")}
    </>
  );

  return (
    <>
      <Modal
        open={open}
        title={t("modal.help.title")}
        titleIcon="help"
        onClose={onClose}
        size="page"
        footer={
          <p className="text-center font-mono text-xs text-on-surface-variant">{versionCredit}</p>
        }
      >
        <p className="mb-4 text-sm text-on-surface-variant">{t("modal.help.hint")}</p>

        <label className="mb-4 block">
          <span className="sr-only">{t("modal.help.search_placeholder")}</span>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("modal.help.search_placeholder")}
            className={`${settingsControlClass} placeholder:text-on-surface-variant`}
            autoComplete="off"
            spellCheck={false}
          />
        </label>

        {visibleSections.length === 0 ? (
          <p className="py-10 text-center text-sm text-on-surface-variant">
            {t("modal.help.search_empty")}
          </p>
        ) : (
          <div className="space-y-1.5 sm:space-y-2">
            {visibleSections.map((section) => (
              <VaultSettingsSection
                key={section.id}
                title={t(helpSectionTitleKey(section.id) as I18nKey)}
                open={searching ? true : openSections.has(section.id)}
                onOpenChange={searching ? undefined : (next) => toggleSection(section.id, next)}
              >
                <div className="space-y-3">
                  {HELP_SECTION_BODY_KEYS[section.id].map((bodyKey) => (
                    <p key={bodyKey} className="text-sm leading-relaxed text-on-surface-variant">
                      {t(bodyKey as I18nKey)}
                    </p>
                  ))}
                  {section.id === "updates" ? (
                    <a
                      href={UPRIV_REPOSITORY.href}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-block font-mono text-sm text-on-surface underline"
                    >
                      {UPRIV_REPOSITORY.shown}
                    </a>
                  ) : null}
                  {section.id === "licenses" ? (
                    <button
                      type="button"
                      onClick={() => void openNotices()}
                      className="text-left font-mono text-sm text-on-surface underline"
                    >
                      {t("modal.info.value.third_party_notices")}
                    </button>
                  ) : null}
                </div>
              </VaultSettingsSection>
            ))}
          </div>
        )}
      </Modal>
      <Toast toast={toast} onDismiss={dismiss} />
    </>
  );
}
