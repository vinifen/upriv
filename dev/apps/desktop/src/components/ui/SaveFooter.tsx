import type { CloseQuestion } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { Button } from "./Button";
import { WindowFooter } from "./WindowFooter";

interface SaveFooterProps {
  save: {
    busy: boolean;
    /** The save has run long enough to show. */
    slow: boolean;
    /** Why the last one failed. */
    failure: string | null;
    /** False while the one that runs is of something else than what the window shows. */
    saving?: boolean;
    /** The last one went through, and nothing was edited since. */
    saved?: boolean;
    /** What it has to say. */
    notice?: string | null;
  };
  question: CloseQuestion;
  canSave: boolean;
  onSave: () => void;
}

/** The footer of a window with a Save, which one press runs, and how that save goes. */
export function SaveFooter({ save, question, canSave, onSave }: SaveFooterProps) {
  const { t } = useTranslation();
  const line = save.busy ? (
    save.slow && (
      <p className="text-on-surface-variant">
        {t(save.saving === false ? "action.saving_other" : "action.saving")}
      </p>
    )
  ) : save.failure ? (
    <p role="alert" className="text-on-error-container">
      {save.failure}
    </p>
  ) : save.notice ? (
    <p className="text-on-surface">{save.notice}</p>
  ) : null;

  return (
    <WindowFooter question={question} line={line}>
      <Button variant="primary" disabled={!canSave || save.busy} onClick={onSave}>
        {t(save.saved ? "action.saved" : "action.save")}
      </Button>
      <p role="status" className="sr-only">
        {save.saved ? t("action.saved") : null}
      </p>
    </WindowFooter>
  );
}
