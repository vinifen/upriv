import { memo, useCallback, useEffect } from "react";
import {
  DEFAULT_DELETE_MODE,
  FILE_MANAGER_PICKER_CACHE_WIPE_RETRY_MS,
  fileManagerBlockingPrompt,
  fileManagerDismissIntent,
  type VaultListItem,
} from "@upriv/shared";
import { useFileManagerSelector, useFileManagerShell } from "@upriv/shared/react";
import { JobStopButton } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { useLogService } from "@/platform/services";
import { ImageFullscreenProvider } from "./editor/image/ImageFullscreen";
import { useFileManager } from "./FileManagerContext";
import { retryPendingPickerCacheWipes, setPickerCacheWipeFailedReporter } from "./lib/osFileImport";
import { FileManagerDock } from "./shell/FileManagerDock";
import { FileManagerModal } from "./shell/FileManagerModal";
import { FileManagerWorkspace } from "./workspace/FileManagerWorkspace";

/**
 * Drawn from the open file managers only, not their workspaces: typing in one
 * vault draws that vault's workspace and leaves this frame and the dock alone.
 */
export const FileManagerLayer = memo(function FileManagerLayer({
  vaults,
}: {
  vaults: readonly VaultListItem[];
}) {
  const { t } = useTranslation();
  const logService = useLogService();
  const { getEntry, getState, minimize, maximize, dismiss, dispatchWorkspace, cancelImports } =
    useFileManager();
  const { entries, maximizedVaultId, focusedVaultId } = useFileManagerShell();
  const maximizedEntry = entries.find((entry) => entry.vaultId === maximizedVaultId) ?? null;
  const suspendMinimize = useFileManagerSelector((state) =>
    Boolean(maximizedVaultId && state.entries[maximizedVaultId]?.workspace.unsavedPrompt),
  );
  const importing = useFileManagerSelector((state) =>
    Boolean(maximizedVaultId && state.entries[maximizedVaultId]?.importInFlight),
  );

  const requestDismiss = useCallback(
    (vaultId: string) => {
      const entry = getEntry(vaultId);
      if (!entry) {
        dismiss(vaultId);
        return;
      }

      const prompt = fileManagerBlockingPrompt(fileManagerDismissIntent(entry));
      if (prompt) {
        if (getState().maximizedVaultId !== vaultId) {
          maximize(vaultId);
        }
        if (entry.workspace.unsavedPrompt?.type !== prompt.type) {
          dispatchWorkspace(vaultId, { type: "set_unsaved_prompt", prompt });
        }
        return;
      }

      dismiss(vaultId);
    },
    [dismiss, dispatchWorkspace, getEntry, getState, maximize],
  );

  useEffect(() => {
    setPickerCacheWipeFailedReporter(() => {
      void logService.recordImportCacheWipeFailed().catch(() => {
        /* session log is best-effort */
      });
    });
    const timer = setInterval(() => {
      void retryPendingPickerCacheWipes();
    }, FILE_MANAGER_PICKER_CACHE_WIPE_RETRY_MS);
    return () => {
      clearInterval(timer);
      setPickerCacheWipeFailedReporter(null);
      void retryPendingPickerCacheWipes();
    };
  }, [logService]);

  return (
    <ImageFullscreenProvider>
      {entries.length > 0 ? (
        <FileManagerModal
          open={maximizedEntry !== null}
          keepMounted
          title={maximizedEntry ? t("modal.file_manager.title") : ""}
          contextTitle={maximizedEntry?.displayName}
          titleAccessory={
            importing && maximizedEntry ? (
              <JobStopButton
                key={maximizedEntry.vaultId}
                stoppingSince={null}
                stoppable
                size="xs"
                hitSlop={6}
                label={t("modal.file_manager.action.stop_import")}
                onStop={() => cancelImports(maximizedEntry.vaultId)}
              />
            ) : null
          }
          suspendMinimize={suspendMinimize}
          onMinimize={() => {
            if (!maximizedEntry || suspendMinimize) return;
            minimize(maximizedEntry.vaultId);
          }}
          onDismiss={() => {
            if (maximizedEntry) requestDismiss(maximizedEntry.vaultId);
          }}
        >
          {entries.map((entry) => (
            <FileManagerWorkspace
              key={entry.vaultId}
              vaultId={entry.vaultId}
              active={entry.vaultId === maximizedVaultId}
              overwrite={
                vaults.find((vault) => vault.id === entry.vaultId)?.overwrite ?? DEFAULT_DELETE_MODE
              }
              onDismissConfirmed={dismiss}
            />
          ))}
        </FileManagerModal>
      ) : null}
      <FileManagerDock
        entries={entries}
        focusedVaultId={focusedVaultId}
        maximizedVaultId={maximizedVaultId}
        onMinimize={minimize}
        onRestore={maximize}
        onDismiss={requestDismiss}
      />
    </ImageFullscreenProvider>
  );
});
