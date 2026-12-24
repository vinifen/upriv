import type { ReactNode } from "react";

/**
 * Why a window's primary action asks for a second press. It sits above the
 * footer's buttons and out of the flow, so they stay exactly where they are;
 * the footer around it is `relative`.
 */
export function FooterNotice({ children }: { children: ReactNode }) {
  return (
    <p className="absolute inset-x-0 bottom-full bg-surface-container-high pb-1.5 text-sm text-on-error-container">
      {children}
    </p>
  );
}
