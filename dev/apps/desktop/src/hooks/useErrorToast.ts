import { useCallback } from "react";
import { sizedErrorMessage, type InsufficientRamOptions } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import type { I18nKey } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { TOAST_DEFAULT_MS, useToast } from "@upriv/shared/react";

/**
 * Toast + translated user-facing errors (`showError(error, fallbackKey)`). A
 * refusal for lack of RAM names the memory it needs and what is free.
 */
export function useErrorToast(defaultMs: number = TOAST_DEFAULT_MS) {
  const { t } = useTranslation();
  const { toast, show, dismiss } = useToast(defaultMs);

  const errorText = useCallback(
    (error: unknown, fallback: I18nKey, options?: InsufficientRamOptions) => {
      const message = sizedErrorMessage(error, desktopErrorI18nKey(error, fallback), options);
      return t(message.key, message.params);
    },
    [t],
  );

  const showError = useCallback(
    (error: unknown, fallback: I18nKey = "error.unexpected", options?: InsufficientRamOptions) => {
      show(errorText(error, fallback, options));
    },
    [errorText, show],
  );

  return { toast, show, showError, errorText, dismiss, t };
}
