import { choiceNameLabel, dataFolderNoticeOffer, dataFolderNoticeText } from "@upriv/shared";
import { useDataFolderNotice } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { Button, IconButton } from "@/components/ui";
import { useTranslation } from "@/i18n";

/**
 * Another data folder than last time is open, or one that was away is back:
 * the two hold different vaults, so the list says which one it shows and
 * offers the other, until the person closes the notice.
 */
export function VaultListDataFolderNotice() {
  const { t } = useTranslation();
  const { notice, opening, open, dismiss } = useDataFolderNotice();
  if (!notice) return null;
  const offer = dataFolderNoticeOffer(notice);
  return (
    <div
      className="mb-4 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 rounded-xl border border-outline-variant bg-surface-container px-4 py-3 text-sm text-on-surface"
      role="status"
    >
      <p className="min-w-0 flex-1 basis-64 leading-relaxed">{dataFolderNoticeText(notice, t)}</p>
      <div className="flex shrink-0 items-center gap-1">
        {offer ? (
          <Button variant="secondary" size="sm" disabled={opening} onClick={open}>
            {t("modal.data_folder.open_choice", { choice: choiceNameLabel(offer, t) })}
          </Button>
        ) : null}
        <IconButton label={t("action.close")} variant="ghost" size="sm" onClick={dismiss}>
          <Icon name="close" size={16} />
        </IconButton>
      </div>
    </div>
  );
}
