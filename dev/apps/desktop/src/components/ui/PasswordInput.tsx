import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type InputHTMLAttributes,
} from "react";
import { Icon } from "@/components/icons/Icon";
import { useTranslation } from "@/i18n";
import { copySensitivePassword } from "@/lib/passwordClipboard";
import { useOptionalClipboardService } from "@/platform/services";
import { IconButton } from "./IconButton";

const COPIED_FEEDBACK_MS = 1600;

export interface PasswordInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  /** Increment to reveal the password (e.g. after generating a new password). */
  revealSignal?: number;
}

export const PasswordInput = forwardRef<HTMLInputElement, PasswordInputProps>(
  function PasswordInput(
    { className, disabled, readOnly, value, revealSignal, onCopy, onCut, ...props },
    ref,
  ) {
    const { t } = useTranslation();
    const clipboard = useOptionalClipboardService();
    const [visible, setVisible] = useState(Boolean(revealSignal && revealSignal > 0));
    const [copied, setCopied] = useState(false);
    const [copyFailed, setCopyFailed] = useState(false);
    const innerRef = useRef<HTMLInputElement | null>(null);
    const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastRevealRef = useRef(revealSignal ?? 0);
    const mountedRef = useRef(true);
    const copyReqRef = useRef(0);
    /** Next controlled `textValue` produced by an intercepted Cut; skip one edit-reset for it. */
    const skipResetForValueRef = useRef<string | null>(null);

    const setInputRef = useCallback(
      (node: HTMLInputElement | null) => {
        innerRef.current = node;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );

    const textValue = typeof value === "string" ? value : "";
    const hasValue = textValue.length > 0;

    useEffect(() => {
      if (revealSignal !== undefined && revealSignal !== lastRevealRef.current) {
        lastRevealRef.current = revealSignal;
        setVisible(revealSignal > 0);
      }
    }, [revealSignal]);

    useEffect(() => {
      if (skipResetForValueRef.current === textValue) {
        skipResetForValueRef.current = null;
        return;
      }
      skipResetForValueRef.current = null;
      copyReqRef.current += 1;
      setCopied(false);
      setCopyFailed(false);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    }, [textValue]);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = null;
        }
      };
    }, []);

    const copyText = useCallback(
      (text: string) => {
        if (!text) return;
        const reqId = ++copyReqRef.current;
        setCopyFailed(false);
        void copySensitivePassword(clipboard, text).then(
          () => {
            if (!mountedRef.current || copyReqRef.current !== reqId) return;
            setCopied(true);
            if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
            copiedTimerRef.current = setTimeout(() => {
              if (!mountedRef.current) return;
              setCopied(false);
              copiedTimerRef.current = null;
            }, COPIED_FEEDBACK_MS);
          },
          () => {
            if (!mountedRef.current || copyReqRef.current !== reqId) return;
            setCopied(false);
            setCopyFailed(true);
          },
        );
      },
      [clipboard],
    );

    const handleCopyButton = () => {
      skipResetForValueRef.current = null;
      const current = typeof value === "string" ? value : (innerRef.current?.value ?? "");
      copyText(current);
    };

    const handleClipboardEvent = (event: ClipboardEvent<HTMLInputElement>, cut: boolean) => {
      if (cut) onCut?.(event);
      else onCopy?.(event);
      if (event.defaultPrevented || !visible) return;
      const input = event.currentTarget;
      const { selectionStart: start, selectionEnd: end } = input;
      if (start === null || end === null || start === end) return;
      if (cut && (input.readOnly || input.disabled)) return;
      const selected = input.value.slice(start, end);
      if (!selected) return;
      event.preventDefault();
      // Keep password copies on the password clipboard path (`clipboard_write_sensitive`),
      // even when rendered inside a vault file manager (such as the PDF viewer).
      event.stopPropagation();
      skipResetForValueRef.current = cut
        ? input.value.slice(0, start) + input.value.slice(end)
        : null;
      copyText(selected);
      if (cut) document.execCommand("delete");
    };

    const invalid = props["aria-invalid"] === true || props["aria-invalid"] === "true";

    return (
      <div className="w-full space-y-1">
        <div
          className={[
            "flex w-full items-center rounded-lg border-0 bg-surface-container-highest text-sm text-on-surface ring-0 transition-shadow",
            invalid
              ? "ring-2 ring-on-error-container has-[>input:focus]:ring-on-error-container"
              : "has-[>input:focus]:ring-2 has-[>input:focus]:ring-accent/40",
            disabled ? "cursor-not-allowed opacity-60" : "",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          <input
            {...props}
            ref={setInputRef}
            value={value}
            disabled={disabled}
            readOnly={readOnly}
            spellCheck={props.spellCheck ?? false}
            type={visible ? "text" : "password"}
            onCopy={(event) => handleClipboardEvent(event, false)}
            onCut={(event) => handleClipboardEvent(event, true)}
            className={[
              "min-w-0 flex-1 border-0 bg-transparent py-2 pl-2.5 pr-1 text-sm text-on-surface outline-none ring-0 disabled:cursor-not-allowed sm:py-2.5 sm:pl-3",
              className,
            ]
              .filter(Boolean)
              .join(" ")}
          />
          <div className="flex shrink-0 items-center pr-1">
            {hasValue ? (
              <IconButton
                type="button"
                label={copied ? t("action.password_copied") : t("action.copy_password")}
                variant="ghost"
                size="sm"
                // Copy stays available while `readOnly`; only `disabled` blocks it.
                disabled={disabled}
                className="h-8 w-8"
                onClick={handleCopyButton}
              >
                <Icon
                  name={copied ? "check" : "copy"}
                  size={16}
                  className={copied ? "text-vault-open" : undefined}
                />
              </IconButton>
            ) : null}
            <IconButton
              type="button"
              label={visible ? t("action.hide_password") : t("action.show_password")}
              variant="ghost"
              size="sm"
              // Reveal stays available while `readOnly` so the user can check / copy the
              // password; only a full `disabled` blocks the eye.
              disabled={disabled}
              className="h-8 w-8"
              onClick={() => setVisible((current) => !current)}
            >
              <Icon name={visible ? "eye-off" : "eye"} size={18} />
            </IconButton>
          </div>
        </div>
        {copyFailed ? (
          <p role="alert" className="text-xs text-on-error-container">
            {t("action.copy_password_failed")}
          </p>
        ) : null}
      </div>
    );
  },
);
