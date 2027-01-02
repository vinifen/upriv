import { type ButtonHTMLAttributes, forwardRef } from "react";

type IconButtonSize = "sm" | "md" | "row" | "row-narrow" | "path";
/** `row-action` = vault row icons; hover uses a step above row hover so it stays visible. */
type IconButtonVariant = "default" | "ghost" | "row-action";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  size?: IconButtonSize;
  variant?: IconButtonVariant;
}

const sizeClass: Record<IconButtonSize, string> = {
  path: "h-7 w-7 rounded-md",
  sm: "h-9 w-9 rounded-md",
  /** Match Button `size="md"` / `CONTROL_HEIGHT_MD`. */
  md: "h-[var(--control-height-md)] w-[var(--control-height-md)] min-h-[var(--control-height-md)] min-w-[var(--control-height-md)] rounded-xl",
  row: "h-11 min-h-11 w-11 min-w-11 rounded-xl",
  /** On a narrow vault row they leave the width to the name and the date. */
  "row-narrow": "h-11 min-h-11 w-9 min-w-9 rounded-xl",
};

const variantClass: Record<IconButtonVariant, string> = {
  default:
    "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface active:bg-surface-container-high",
  ghost:
    "bg-transparent text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface active:bg-surface-container-high",
  "row-action":
    "bg-transparent text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface active:bg-surface-container-highest",
};

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      label,
      size = "sm",
      variant = "default",
      className = "",
      type = "button",
      children,
      ...props
    },
    ref,
  ) => (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      className={[
        "inline-flex shrink-0 items-center justify-center transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        "disabled:pointer-events-none disabled:opacity-50",
        sizeClass[size],
        variantClass[variant],
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      {...props}
    >
      {children}
    </button>
  ),
);

IconButton.displayName = "IconButton";
