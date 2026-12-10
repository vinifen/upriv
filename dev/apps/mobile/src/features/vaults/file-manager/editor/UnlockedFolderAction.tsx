import { Button } from "@/components/ui";
import { useTranslation } from "@/i18n";
import type { FileManagerApi } from "../hooks/useVaultFileManager";

type FolderOffer = "send" | "show";

/**
 * Where a file Upriv cannot show can be opened instead: `send` for a
 * plain-text vault whose folder lacks it, `show` while the unlocked folder is
 * ready. Upriv launches no app of its own for it.
 */
export function unlockedFolderOffer(
  fm: Pick<FileManagerApi, "folderPresence" | "osFolderAvailable">,
  path: string,
): FolderOffer | null {
  if (fm.folderPresence?.get(path) === "none") return "send";
  return fm.osFolderAvailable ? "show" : null;
}

/** The button for {@link unlockedFolderOffer}: Send to folder, or Show in unlocked folder. */
export function UnlockedFolderAction({ fm, path }: { fm: FileManagerApi; path: string }) {
  const { t } = useTranslation();
  const offer = unlockedFolderOffer(fm, path);
  if (offer === "send") {
    return (
      <Button
        label={t("modal.file_manager.context.send_to_folder")}
        variant="ghost"
        size="sm"
        onPress={() => void fm.sendToFolder([path])}
      />
    );
  }
  if (offer === "show") {
    return (
      <Button
        label={t("modal.file_manager.context.show_in_unlocked_folder")}
        variant="ghost"
        size="sm"
        onPress={() => void fm.openInSystemFileManager(path)}
      />
    );
  }
  return null;
}
