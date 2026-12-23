import {
  IMPORT_BLOCK_REASON_I18N,
  importBlockedCopy,
  importBlockedUnnamed,
  type ImportBlockedReport,
} from "@upriv/shared";
import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";

interface ImportBlockedModalProps {
  /** `null` while no import has a question or items to name. */
  report: ImportBlockedReport | null;
  /** Import again, with the answer of the window's button (`importAnswer`). */
  onProceed: () => void;
  /** Closed: an import that asked stays cancelled. */
  onClose: () => void;
  /** Stacks the window above the surface that opened it. */
  rootClassName?: string;
}

/**
 * What an import asks before it imports anything, or the items it left out
 * (`importBlockedCopy`). Items are named with why, from the chosen file or
 * folder; a folder none of whose files got in is one line with its count. A
 * long list scrolls, and a line counts the items no line covers. Refused,
 * nothing was imported: the person cancels or imports without them, and when
 * the chosen item itself is one, only Close is left. An archive that unpacks
 * to a lot of data lists nothing: the person cancels or imports it anyway.
 * Left out, the rest is in the vault, and the window only reports them.
 * Stopped, it says the import stopped and counts the files the stop kept out.
 */
export function ImportBlockedModal({
  report,
  onProceed,
  onClose,
  rootClassName,
}: ImportBlockedModalProps) {
  const { t } = useTranslation();
  const blocked = report && report.stage !== "large" ? report.blocked : null;
  const more = blocked ? importBlockedUnnamed(blocked) : 0;
  const copy = report ? importBlockedCopy(report) : null;
  const title = copy ? t(copy.title) : "";
  return (
    <Modal
      open={report !== null}
      title={title}
      titleIcon="warning"
      contextTitle={report?.vaultName}
      onClose={onClose}
      panelClassName="max-w-xl"
      rootClassName={rootClassName}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          {copy?.proceed ? (
            <>
              <Button variant="ghost" size="sm" onClick={onClose}>
                {t("action.cancel")}
              </Button>
              <Button variant="primary" size="sm" onClick={onProceed}>
                {t(copy.proceed)}
              </Button>
            </>
          ) : (
            <Button variant="primary" size="sm" onClick={onClose}>
              {t("action.close")}
            </Button>
          )}
        </div>
      }
    >
      {copy ? (
        <div className="space-y-3">
          <p className="text-sm leading-relaxed text-on-surface-variant">
            {t(copy.body.key, copy.body.params)}
          </p>
          {copy.count ? (
            <p className="text-sm font-medium text-on-surface">
              {t(copy.count.key, copy.count.params)}
            </p>
          ) : null}
          {blocked ? (
            <ul
              aria-label={title}
              className="max-h-72 divide-y divide-outline-variant/40 overflow-y-auto rounded-xl bg-surface-container"
            >
              {blocked.items.map((item, index) => (
                <li key={`${index}:${item.path}`} className="px-3 py-2">
                  <span className="block break-all font-mono text-xs text-on-surface">
                    {item.path}
                  </span>
                  {item.files !== undefined ? (
                    <span className="mt-0.5 block text-xs font-medium text-on-surface">
                      {item.files === 1
                        ? t("modal.import_blocked.folder_nothing_one")
                        : t("modal.import_blocked.folder_nothing", { count: String(item.files) })}
                    </span>
                  ) : null}
                  <span className="mt-0.5 block text-xs text-on-surface-variant">
                    {t(IMPORT_BLOCK_REASON_I18N[item.reason])}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {more > 0 ? (
            <p className="text-xs text-on-surface-variant">
              {more === 1
                ? t("modal.import_blocked.more_one")
                : t("modal.import_blocked.more", { count: String(more) })}
            </p>
          ) : null}
          {copy.notReached ? (
            <p className="text-sm text-on-surface">
              {t(copy.notReached.key, copy.notReached.params)}
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
