import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { findPasswordSpace, PASSWORD_SPACE_I18N_KEYS } from "@upriv/shared";
import { Icon } from "@/components/icons/Icon";
import { useTranslation } from "@/i18n";
import { copySensitivePassword } from "@/lib/passwordClipboard";
import { useOptionalClipboardService } from "@/platform/services";
import { IconButton } from "./IconButton";

const COPIED_FEEDBACK_MS = 1600;

export type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  /** It repeats the password typed above it, whose field already says where its spaces are. */
  confirmation?: boolean;
};

/** The copy or cut `event` asks for. A layout with other letters answers by the key's place. */
function clipboardShortcut(event: KeyboardEvent): "copy" | "cut" | null {
  const { key, code, altKey, shiftKey } = event;
  const mod = event.ctrlKey || event.metaKey;
  if (altKey) return null;
  if (shiftKey) return key === "Delete" && !mod ? "cut" : null;
  if (!mod) return null;
  if (key === "Insert") return "copy";
  const letter = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : code;
  if (letter === "KeyC") return "copy";
  return letter === "KeyX" ? "cut" : null;
}

/** A password field. It says where what it holds has a space, since nobody sees it. */
export const PasswordInput = forwardRef<HTMLInputElement, PasswordInputProps>(
  function PasswordInput(
    {
      className,
      disabled,
      readOnly,
      value,
      confirmation = false,
      onCopy,
      onCut,
      onKeyDown,
      ...props
    },
    ref,
  ) {
    const { t } = useTranslation();
    const clipboard = useOptionalClipboardService();
    const [visible, setVisible] = useState(false);
    const [copied, setCopied] = useState(false);
    const [copyFailed, setCopyFailed] = useState(false);
    const innerRef = useRef<HTMLInputElement | null>(null);
    const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    const space = confirmation ? null : findPasswordSpace(textValue);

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

    /** Copy or cut what is selected in the field, in place of what `event` does by itself. */
    const takeSelection = (event: SyntheticEvent<HTMLInputElement>, cut: boolean) => {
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

    const handleClipboardEvent = (event: ClipboardEvent<HTMLInputElement>, cut: boolean) => {
      if (cut) onCut?.(event);
      else onCopy?.(event);
      if (!event.defaultPrevented) takeSelection(event, cut);
    };

    // A hidden field gets no copy or cut event from the browser, so its keys copy here.
    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      onKeyDown?.(event);
      if (visible || event.defaultPrevented) return;
      const shortcut = clipboardShortcut(event);
      if (shortcut) takeSelection(event, shortcut === "cut");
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
            onKeyDown={handleKeyDown}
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
        <p aria-live="polite" className="text-xs text-on-surface-variant empty:hidden">
          {space ? t(PASSWORD_SPACE_I18N_KEYS[space]) : null}
        </p>
        {copyFailed ? (
          <p role="alert" className="text-xs text-on-error-container">
            {t("action.copy_password_failed")}
          </p>
        ) : null}
      </div>
    );
  },
);
