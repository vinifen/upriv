import { dataFolderTooNew, type VaultGroupsUnavailable } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTooNew } from "@/platform/services";

interface VaultListTooNewNoticesProps {
  /** Why the groups did not load, from the list. */
  groupsUnavailable: VaultGroupsUnavailable | null;
}

const NOTICE_CLASS =
  "mb-4 rounded-xl border border-error-container/40 bg-error-container/10 px-4 py-3 text-sm text-on-surface";

/**
 * What a newer Upriv wrote into the data folder in use: the banner while
 * core's set holds any of its files, and the groups' line where the groups go
 * while a newer Upriv wrote them.
 */
export function VaultListTooNewNotices({ groupsUnavailable }: VaultListTooNewNoticesProps) {
  const { t } = useTranslation();
  const files = useTooNew();
  const banner = dataFolderTooNew(files);
  const groupsLine = groupsUnavailable === "too_new";
  if (!banner && !groupsLine) return null;
  return (
    <>
      {banner ? (
        <p className={NOTICE_CLASS} role="alert">
          {t("vault.list.too_new_banner")}
        </p>
      ) : null}
      {groupsLine ? (
        <p className={NOTICE_CLASS} role="status">
          {t("vault.group.too_new")}
        </p>
      ) : null}
    </>
  );
}
