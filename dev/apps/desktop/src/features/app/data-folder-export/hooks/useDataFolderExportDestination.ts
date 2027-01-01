import { useCallback, useState } from "react";
import { dataFolderZipDefaultName, textForFileName } from "@upriv/shared";
import { useExportFolder } from "@/hooks/useExportFolder";
import { useTranslation } from "@/i18n";
import type { DataFolderExportDestination } from "../dataFolderExportTypes";

/**
 * The folder is a path the person types or picks. It stays while the vault
 * list is up, across exports and when the window closes. The name starts as
 * `upriv-<UTC stamp>` and starts over when asked. Include backups starts off,
 * Include logs off.
 */
export function useDataFolderExportDestination(): DataFolderExportDestination {
  const { t } = useTranslation();
  const folder = useExportFolder(t("modal.data_folder_export.picker_title"));
  const [zipName, setZipNameText] = useState(() => dataFolderZipDefaultName(new Date()));
  const [includeBackups, setIncludeBackups] =
    useState<DataFolderExportDestination["includeBackups"]>("none");
  const [includeLogs, setIncludeLogs] = useState(false);

  /** Emoji show as the `_` the file name holds for them. */
  const setZipName = useCallback((name: string) => setZipNameText(textForFileName(name)), []);
  const resetZipName = useCallback(() => {
    setZipNameText(dataFolderZipDefaultName(new Date()));
    setIncludeBackups("none");
  }, []);

  return {
    folder,
    zipName,
    setZipName,
    resetZipName,
    includeBackups,
    setIncludeBackups,
    includeLogs,
    setIncludeLogs,
  };
}
