import { isContentUri } from "@upriv/shared";
import { useToast } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { IconButton, Toast } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { copyPlainText } from "@/lib/plainClipboard";

/**
 * Copying a folder's path as plain text, for a button or a menu item: `copy`
 * writes it and says so in `toast`, which the caller renders once. A phone's
 * folder is a storage-access address no app can use as text: `copyable` is
 * false for it.
 */
export function useCopyPath() {
  const { t } = useTranslation();
  const { toast, show, dismiss } = useToast();
  const copyable = (path: string | null | undefined): path is string =>
    Boolean(path?.trim()) && !isContentUri(path ?? "");
  const copy = async (path: string) => {
    show(
      (await copyPlainText(path)) ? t("toast.path_copied", { path }) : t("toast.path_copy_failed"),
    );
  };
  return { copyable, copy, toast: <Toast toast={toast} onDismiss={dismiss} /> };
}

/** Copies a folder's path, beside the button that opens it. */
export function CopyPathButton({
  path,
  inset = false,
  row = false,
}: {
  path: string | null | undefined;
  /** Fills the path field’s height so the hit target is the whole right edge. */
  inset?: boolean;
  /** Sits among a list row's action buttons. */
  row?: boolean;
}) {
  const { t } = useTranslation();
  const paths = useCopyPath();
  if (!paths.copyable(path)) return null;
  const label = t("folder_list.action.copy_path");
  const copy = () => void paths.copy(path);

  return (
    <>
      {inset ? (
        <button
          type="button"
          aria-label={label}
          title={label}
          onClick={copy}
          className="inline-flex w-9 shrink-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent items-center justify-center text-on-surface-variant outline-none hover:bg-surface-container-high hover:text-on-surface active:bg-surface-container-high"
        >
          <Icon name="copy" size={18} />
        </button>
      ) : row ? (
        <IconButton
          label={label}
          size="path"
          variant="row-action"
          className="text-on-surface-variant hover:bg-accent/15 hover:text-accent"
          onClick={copy}
        >
          <Icon name="copy" size={18} />
        </IconButton>
      ) : (
        <IconButton label={label} size="path" variant="ghost" onClick={copy}>
          <Icon name="copy" size={18} />
        </IconButton>
      )}
      {paths.toast}
    </>
  );
}
