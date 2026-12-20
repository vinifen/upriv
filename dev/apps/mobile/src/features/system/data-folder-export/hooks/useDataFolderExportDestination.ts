import { useCallback, useState } from "react";
import { dataFolderZipDefaultName } from "@upriv/shared";
import { useExportFolder } from "@/hooks/useExportFolder";
import { useTranslation } from "@/i18n";
import type { DataFolderExportDestination } from "../dataFolderExportTypes";

/**
 * A picked folder holds a storage-access grant. It stays for the next export,
 * also when the window closes, and is let go when another is picked and when
 * the vault list goes away. The name starts as `upriv-<UTC stamp>` and starts
 * over when asked. Include backups starts off, Include logs off.
 */
export function useDataFolderExportDestination(): DataFolderExportDestination {
  const { t } = useTranslation();
  const folder = useExportFolder(t("modal.data_folder_export.picker_title"));
  const [zipName, setZipName] = useState(() => dataFolderZipDefaultName(new Date()));
  const [includeBackups, setIncludeBackups] =
    useState<DataFolderExportDestination["includeBackups"]>("none");
  const [includeLogs, setIncludeLogs] = useState(false);

  const resetZipName = useCallback(() => {
    setZipName(dataFolderZipDefaultName(new Date()));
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
