import { useEffect, useRef } from "react";
import type { I18nKey, DataFolderConfirmAction, DataFolderConfirmNote } from "@upriv/shared";
import { Button } from "@/components/ui";
import { useOperationLimit } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";

interface DataFolderConfirmFooterProps {
  busy: boolean;
  /** A folder check is pending, the folder cannot be used, or the draft is unchanged. */
  blocked: boolean;
  confirmOpen: boolean;
  /** Side-effect reminders shown only while confirming, with the folder each names. */
  notes?: readonly DataFolderConfirmNote[];
  /** Extra already-translated warning lines shown alongside `notes` while confirming. */
  extraNotes?: readonly string[];
  /**
   * The Gate's Setup uses Continue; the Data folder window uses Apply.
   * @default "continue"
   */
  primaryAction?: DataFolderConfirmAction;
  /** Shown above the primary when not confirming (e.g. folder inspect in progress). */
  idleStatusKey?: I18nKey;
  /** Success line (e.g. Applied) — replaces idle/confirm copy while set. */
  successKey?: I18nKey;
  /** First click — open the confirm step. */
  onRequestPrimary: () => void;
  /** Second click — run the side effects. */
  onConfirmPrimary: () => void;
  onCancelConfirm: () => void;
  /** `OPERATION_LIMIT_MS` passed while `busy` — parent must clear busy and surface retry/error. */
  onBusyTimeout?: () => void;
}

/**
 * Two-step primary footer: first click opens confirm + notes; second click commits.
 * Primary stays first in the DOM so Cancel mounts below / left of the click target
 * (`flex-col` + `sm:flex-row-reverse`) and does not flash under the pointer.
 */
export function DataFolderConfirmFooter({
  busy,
  blocked,
  confirmOpen,
  notes = [],
  extraNotes = [],
  primaryAction = "continue",
  idleStatusKey,
  successKey,
  onRequestPrimary,
  onConfirmPrimary,
  onCancelConfirm,
  onBusyTimeout,
}: DataFolderConfirmFooterProps) {
  const { t } = useTranslation();
  const primaryDisabled = busy || blocked;
  const isApply = primaryAction === "apply";
  const showIdleStatus = !confirmOpen && !successKey && idleStatusKey != null;
  const limit = useOperationLimit(busy && !successKey);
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
        {successKey ? (
          <p className="text-vault-open" role="status">
            {t(successKey)}
          </p>
        ) : confirmOpen ? (
          <div className="space-y-1.5 text-on-surface-variant">
            <p>
              {t(
                isApply
                  ? "modal.data_folder.apply_confirm"
                  : "modal.data_folder_gate.continue_confirm",
              )}
            </p>
            {notes.map((note) => (
              <p key={note.key} className="text-on-error-container">
                {t(note.key, note.params)}
              </p>
            ))}
            {extraNotes.map((note) => (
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
