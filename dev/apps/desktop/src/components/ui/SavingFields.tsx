import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { CloseQuestion } from "@upriv/shared/react";

interface SavingFieldsProps {
  /** What the fields hold is being saved: none of them changes until it ends. */
  saving: boolean;
  /** The save has run long enough to show, so a quick one never flashes. */
  slow: boolean;
  /** A press on the fields takes an open question back. */
  question: CloseQuestion;
  children: ReactNode;
}

/** The fields of a window with a Save. */
export function SavingFields({ saving, slow, question, children }: SavingFieldsProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.toggleAttribute("inert", saving);
  }, [saving]);
  return (
    <div
      ref={ref}
      aria-busy={saving}
      onPointerDown={question.keepEditing}
      className={[
        "space-y-1.5 transition-opacity sm:space-y-2",
        saving && slow ? "opacity-60" : "",
      ].join(" ")}
    >
      {children}
    </div>
  );
}
