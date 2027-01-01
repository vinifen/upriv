import { useEffect, useRef } from "react";
import type { DataFolderPrimaryAction, I18nKey } from "@upriv/shared";
import { Button } from "@/components/ui";
import { useOperationLimit } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";

interface DataFolderConfirmFooterProps {
  busy: boolean;
  /** A folder check is pending, the folder cannot be used, or the draft is unchanged. */
  blocked: boolean;
  confirmOpen: boolean;
  /** What the primary action does, said above it before the press. */
  notes?: readonly string[];
  /** What confirming does, said while the second press is asked for. */
  confirmNotes?: readonly string[];
  /**
   * The Gate's Setup uses Continue; the Data folder window uses Apply.
   * @default "continue"
   */
  primaryAction?: DataFolderPrimaryAction;
  /** Shown above the primary when not confirming (e.g. folder inspect in progress). */
  idleStatusKey?: I18nKey;
  /** The press on the primary: it runs, or asks for a second press (`confirmOpen`). */
  onRequestPrimary: () => void;
  /** The second press. */
  onConfirmPrimary: () => void;
  onCancelConfirm: () => void;
  /** `OPERATION_LIMIT_MS` passed while `busy` — parent must clear busy and surface retry/error. */
  onBusyTimeout?: () => void;
}

/**
 * The primary action of a data folder window, with what it does above it and,
 * while `confirmOpen`, the second press that runs it.
 * Primary stays first in the DOM so Cancel mounts below / left of the click target
 * (`flex-col` + `sm:flex-row-reverse`) and does not flash under the pointer.
 */
export function DataFolderConfirmFooter({
  busy,
  blocked,
  confirmOpen,
  notes = [],
  confirmNotes = [],
  primaryAction = "continue",
  idleStatusKey,
  onRequestPrimary,
  onConfirmPrimary,
  onCancelConfirm,
  onBusyTimeout,
}: DataFolderConfirmFooterProps) {
  const { t } = useTranslation();
  const primaryDisabled = busy || blocked;
  const isApply = primaryAction === "apply";
  const showIdleStatus = !confirmOpen && idleStatusKey != null;
  const limit = useOperationLimit(busy);
  const timedOutNotified = useRef(false);

  useEffect(() => {
    if (!busy) {
      timedOutNotified.current = false;
      return;
    }
    if (!limit.timedOut || timedOutNotified.current) return;
    timedOutNotified.current = true;
    onBusyTimeout?.();
  }, [limit.timedOut, busy, onBusyTimeout]);

  return (
    <div className="flex flex-col gap-3" aria-busy={showIdleStatus || busy || undefined}>
      <div className="text-sm" aria-live="polite">
        {confirmOpen ? (
          <div className="space-y-1.5 text-on-surface-variant">
            <p>
              {t(
                isApply
                  ? "modal.data_folder.apply_confirm"
                  : "modal.data_folder_gate.continue_confirm",
              )}
            </p>
            {confirmNotes.map((note) => (
              <p key={note} className="text-on-error-container">
                {note}
              </p>
            ))}
          </div>
        ) : showIdleStatus ? (
          <p className="text-on-surface-variant" role="status">
            {t(idleStatusKey)}
          </p>
        ) : busy && limit.visible ? (
          <p className="text-on-surface-variant" role="status">
            {t("modal.data_folder_setup.busy")}
          </p>
        ) : notes.length > 0 ? (
          <div className="space-y-1.5 text-on-surface-variant">
            {notes.map((note) => (
              <p key={note} className="break-words">
                {note}
              </p>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:flex-wrap sm:justify-start [&_button]:w-full sm:[&_button]:w-auto">
        <Button
          variant="primary"
          size="md"
          disabled={primaryDisabled}
          onClick={confirmOpen ? onConfirmPrimary : onRequestPrimary}
        >
          {confirmOpen
            ? t(
                isApply
                  ? "modal.data_folder.apply_confirm_action"
                  : "modal.data_folder_gate.continue_confirm_action",
              )
            : t(isApply ? "action.apply" : "action.continue")}
        </Button>
        {confirmOpen ? (
          <Button variant="ghost" size="md" disabled={busy} onClick={onCancelConfirm}>
            {t("action.cancel")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
