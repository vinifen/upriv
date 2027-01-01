import { dataFolderTooNew, type VaultGroupsUnavailable } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTooNew } from "@/platform/services";

interface VaultListNoticesProps {
  /** Why the groups did not load, from the list. */
  groupsUnavailable: VaultGroupsUnavailable | null;
  /** Some vault is not in the list, because its drive was mounted without the letters of its name. */
  lettersLost: boolean;
}

const NOTICE_CLASS =
  "mb-4 rounded-xl border border-error-container/40 bg-error-container/10 px-4 py-3 text-sm text-on-surface";

/**
 * What the list says above its rows: that a newer Upriv wrote files of the
 * data folder in use, that its groups are among them, and that some vaults are
 * not listed.
 */
export function VaultListNotices({ groupsUnavailable, lettersLost }: VaultListNoticesProps) {
  const { t } = useTranslation();
  const files = useTooNew();
  const banner = dataFolderTooNew(files);
  const groupsLine = groupsUnavailable === "too_new";
  if (!banner && !groupsLine && !lettersLost) return null;
  return (
    <>
      {banner ? (
        <p className={NOTICE_CLASS} role="alert">
          {t("vault.list.too_new_banner")}
        </p>
      ) : null}
      {lettersLost ? (
        <p className={NOTICE_CLASS} role="status">
          {t("vault.list.letters_lost")}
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
