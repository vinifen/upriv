import { useFileNoticeToasts, useToast } from "@upriv/shared/react";
import { Toast } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { useServices } from "@/platform/services";

/**
 * What core did on its own to a file it could not read: one toast for each
 * answer that carries notices, whichever screen is up, the Gate's included.
 */
export function FileNoticeToasts() {
  const { fileNotices } = useServices();
  const { t } = useTranslation();
  const { toast, show, dismiss } = useToast();
  useFileNoticeToasts(fileNotices, show, t);
  // Above the Gate's windows, as the Gate's own toast is.
  return <Toast toast={toast} onDismiss={dismiss} className="z-[230]" />;
}
