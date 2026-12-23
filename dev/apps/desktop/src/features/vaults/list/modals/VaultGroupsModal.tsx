import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Modal } from "@/components/ui";
import { AppSettingsGroupsSection } from "@/features/system/settings/appSettingsForm";
import { useAppSettingsContext } from "@/features/system/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  APP_SETTINGS_ERROR_I18N_KEYS,
  isRpcError,
  validateDisplayName,
  normalizeStoredName,
  type VaultGroup,
  type VaultListItem,
} from "@upriv/shared";
import { useWindowSave } from "@upriv/shared/react";

interface VaultGroupsModalProps {
  open: boolean;
  onClose: () => void;
  vaults: VaultListItem[];
  groups: VaultGroup[];
  includeHidden?: boolean;
  onCreateGroup: (displayName: string, groupedVaultIds: string[], hidden: boolean) => Promise<void>;
  /** List toast. */
  onNotice: (message: string) => void;
  onBusyTimeout?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

/** Create groups — opened from the list header ⋯ menu. */
export function VaultGroupsModal({
  open,
  onClose,
  vaults,
  groups,
  includeHidden = false,
  onCreateGroup,
  onNotice,
  onBusyTimeout,
  onDirtyChange,
}: VaultGroupsModalProps) {
  const { t } = useTranslation();
  const { settingsOnDisk, reportDataFolderIntegrityFailure } = useAppSettingsContext();

  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [groupedVaultIds, setGroupedVaultIds] = useState<string[]>([]);
  const [hidden, setHidden] = useState(false);
  const save = useWindowSave({
    windowKey: open ? "new" : null,
    onClose,
    onNotice,
    onTimeout: onBusyTimeout,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) =>
      desktopErrorI18nKey(
        error,
        isRpcError(error) && error.code === "invalid_request"
          ? APP_SETTINGS_ERROR_I18N_KEYS.INVALID_REQUEST
          : APP_SETTINGS_ERROR_I18N_KEYS.SAVE_FAILED,
      ),
  });

  const pendingGroupName = normalizeStoredName(newGroupName);
  const isDirty = pendingGroupName.length > 0;

  useEffect(() => {
    onDirtyChange?.(open && isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange, open]);

  useEffect(() => {
    if (open) return;
    setNewGroupName("");
    setGroupedVaultIds([]);
    setHidden(false);
    setSaveConfirmOpen(false);
    setDiscardConfirmOpen(false);
  }, [open]);

  useEffect(() => {
    if (!isDirty) setSaveConfirmOpen(false);
  }, [isDirty]);

  const dismissFooterConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    setSaveConfirmOpen(false);
  }, []);

  /** The form changed: a pending question, or why the last save failed, no longer fits it. */
  const edited = () => {
    dismissFooterConfirm();
    save.clearFailure();
  };

  const hadOnDiskRef = useRef(false);
  useEffect(() => {
    if (settingsOnDisk) hadOnDiskRef.current = true;
  }, [settingsOnDisk]);

  useEffect(() => {
    if (!open || settingsOnDisk || !hadOnDiskRef.current) return;
    onClose();
  }, [open, settingsOnDisk, onClose]);

  const requestClose = () => {
    if (save.busy) {
      onClose();
      return;
    }
    if (discardConfirmOpen || saveConfirmOpen) {
      dismissFooterConfirm();
      return;
    }
    if (isDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  };

  const handleSaveClick = () => {
    if (saveBlocked) return;
    save.clearFailure();
    setSaveConfirmOpen(true);
  };

  const commitSave = () => {
    if (!isDirty || save.busy) return;
    dismissFooterConfirm();
    save.run(
      () => onCreateGroup(pendingGroupName, groupedVaultIds, hidden),
      t("toast.group_created", { name: pendingGroupName }),
    );
  };

  const saveBlocked =
    !isDirty || save.busy || saveConfirmOpen || validateDisplayName(pendingGroupName) !== null;

  const footer = (
    <div className="flex flex-col gap-3">
      <div className="text-sm" aria-live="polite">
        {discardConfirmOpen ? (
          <p className="text-on-surface-variant">{t("modal.settings.discard_confirm")}</p>
        ) : saveConfirmOpen ? (
          <p className="text-on-surface-variant">{t("modal.groups.save_confirm")}</p>
        ) : save.failure ? (
          <p role="alert" className="text-on-error-container">
            {save.failure}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:flex-wrap sm:justify-start [&_button]:w-full sm:[&_button]:w-auto">
        {discardConfirmOpen ? (
          <>
            <Button variant="danger" size="md" onClick={onClose}>
              {t("modal.settings.discard_confirm_action")}
            </Button>
            <Button variant="ghost" size="md" onClick={dismissFooterConfirm}>
              {t("modal.settings.discard_keep_editing")}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="primary"
              size="md"
              disabled={!saveConfirmOpen && saveBlocked}
              onClick={saveConfirmOpen ? commitSave : handleSaveClick}
            >
              {saveConfirmOpen ? t("modal.settings.save_confirm_action") : t("modal.settings.save")}
            </Button>
            {saveConfirmOpen ? (
              <Button variant="ghost" size="md" onClick={dismissFooterConfirm}>
                {t("modal.settings.save_cancel")}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );

  return (
    <Modal
      open={open}
      title={t("app.menu.groups")}
      titleIcon="layers"
      onClose={requestClose}
      panelClassName="max-w-3xl"
      footer={footer}
    >
      <div
        className="space-y-1.5 sm:space-y-2"
        onPointerDown={() => {
          if (discardConfirmOpen || saveConfirmOpen) dismissFooterConfirm();
        }}
      >
        <AppSettingsGroupsSection
          vaults={vaults}
          groups={groups}
          includeHidden={includeHidden}
          newGroupName={newGroupName}
          groupedVaultIds={groupedVaultIds}
          hidden={hidden}
          onHiddenChange={(next) => {
            setHidden(next);
            edited();
          }}
          onNewGroupNameChange={(name) => {
            setNewGroupName(name);
            edited();
          }}
          onToggleGroupedVault={(vaultId) => {
            setGroupedVaultIds((current) =>
              current.includes(vaultId)
                ? current.filter((id) => id !== vaultId)
                : [...current, vaultId],
            );
            edited();
          }}
        />
      </div>
    </Modal>
  );
}
