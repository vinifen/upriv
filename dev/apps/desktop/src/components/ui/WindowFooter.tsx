import type { ReactNode } from "react";
import type { CloseQuestion } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { Button } from "./Button";

interface WindowFooterProps {
  question: Pick<CloseQuestion, "asking" | "keepEditing" | "discard">;
  /** What the window says above its buttons. */
  line: ReactNode;
  /** Its buttons, the main one first. */
  children: ReactNode;
}

/** The footer of a window with edits: leaving them unsaved asks here, in the place of its buttons. */
export function WindowFooter({ question, line, children }: WindowFooterProps) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      <div className="text-sm empty:hidden" aria-live="polite">
        {question.asking ? (
          <p className="text-on-surface-variant">{t("modal.unsaved.question")}</p>
        ) : (
          line
        )}
      </div>
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:flex-wrap sm:justify-start [&_button]:w-full sm:[&_button]:w-auto">
        {question.asking ? (
          <>
            <Button variant="danger" onClick={question.discard}>
              {t("modal.unsaved.discard")}
            </Button>
            <Button variant="ghost" onClick={question.keepEditing}>
              {t("modal.unsaved.keep_editing")}
            </Button>
          </>
        ) : (
          children
        )}
      </div>
    </div>
  );
}
