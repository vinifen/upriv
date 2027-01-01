import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { CopyPathButton } from "@/components/CopyPathButton";
import { RevealPathButton } from "@/components/RevealPathButton";

interface PathFieldProps {
  value: string;
  /** Location the button opens. Defaults to `value`. */
  openPath?: string | null;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  disabled?: boolean;
  placeholder?: string;
  id?: string;
  /** The field's name for a screen reader where no `<label>` names it by `id`. */
  label?: string;
  invalid?: boolean;
  className?: string;
}

/**
 * Scroll a path longer than its field to its end, what tells one folder from
 * another. Left alone while the person is in the field.
 */
function showPathEnd(input: HTMLInputElement | null) {
  if (input && input !== document.activeElement) input.scrollLeft = input.scrollWidth;
}

/**
 * One path rectangle with Copy path and the file-manager button inside it,
 * while it holds a path. The buttons are flex siblings, so they stay inside
 * the rounded box. While nobody types in it, a long path shows its end. The
 * ref is the text input.
 */
export const PathField = forwardRef<HTMLInputElement, PathFieldProps>(function PathField(
  {
    value,
    openPath,
    onChange,
    readOnly = false,
    disabled = false,
    placeholder,
    id,
    label,
    invalid = false,
    className = "",
  },
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => inputRef.current as HTMLInputElement, []);
  // At every draw: Chromium also takes the text back to its start when a list moves the field.
  useLayoutEffect(() => showPathEnd(inputRef.current));
  const locked = readOnly || disabled || !onChange;
  return (
    <div
      className={[
        "flex min-h-10 min-w-0 items-stretch overflow-hidden rounded-lg bg-surface-container-highest",
        invalid
          ? "ring-2 ring-on-error-container"
          : "ring-0 focus-within:ring-2 focus-within:ring-accent/40",
        disabled ? "opacity-60" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <input
        ref={inputRef}
        id={id}
        type="text"
        value={value}
        readOnly={locked}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={invalid ? true : undefined}
        onChange={onChange ? (event) => onChange(event.target.value) : undefined}
        // Chromium takes the text back to its start right after a blur.
        onBlur={() => requestAnimationFrame(() => showPathEnd(inputRef.current))}
        className={[
          "min-w-0 flex-1 border-0 bg-transparent px-3 py-2 font-mono text-xs text-on-surface outline-none",
          "placeholder:text-on-surface-variant",
          locked ? "cursor-default" : "",
          disabled ? "cursor-not-allowed" : "",
        ]
          .filter(Boolean)
          .join(" ")}
      />
      <div className="flex shrink-0 gap-0.5">
        <CopyPathButton path={value} inset />
        <RevealPathButton path={openPath ?? value} inset />
      </div>
    </div>
  );
});
