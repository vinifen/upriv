import type { ReactNode } from "react";

/** Why what a window started failed, on a line of its own above the footer's buttons. */
export function FooterFailure({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="w-full text-sm text-on-error-container">
      {children}
    </p>
  );
}
