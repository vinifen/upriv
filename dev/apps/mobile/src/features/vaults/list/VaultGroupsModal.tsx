import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  APP_SETTINGS_ERROR_I18N_KEYS,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  isRpcError,
  validateDisplayName,
  normalizeStoredName,
  type VaultGroup,
  type VaultListItem,
} from "@upriv/shared";
import { useAppSettingsContext } from "@/features/system/settings";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { Button, Modal, ModalFooterActions } from "@/components/ui";
import {
  FieldHint,
  FieldLabel,
  SwitchRow,
  ThemedInput,
  DisplayNameFieldError,
} from "@/components/settings";
import { useTapNotPan } from "@/components/ui/ScrimDismiss";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useWindowSave } from "@upriv/shared/react";
import { GroupedVaultPicker } from "@/features/vaults/list/GroupedVaultPicker";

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
  const { colors, typography } = useTheme();
  const { settingsOnDisk, reportDataFolderIntegrityFailure } = useAppSettingsContext();

  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const nameRef = useOpeningFocus(newGroupName, open);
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
      mobileErrorI18nKey(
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
  const dismissConfirmOnBodyTap = useTapNotPan(
    dismissFooterConfirm,
    discardConfirmOpen || saveConfirmOpen,
  );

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
    <View style={styles.footerCol}>
      <View>
        {discardConfirmOpen ? (
          <Text style={typography.bodyMuted}>{t("modal.settings.discard_confirm")}</Text>
        ) : saveConfirmOpen ? (
          <Text style={typography.bodyMuted}>{t("modal.groups.save_confirm")}</Text>
        ) : save.failure ? (
          <Text
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.onErrorContainer }]}
          >
            {save.failure}
          </Text>
        ) : null}
      </View>
      {discardConfirmOpen ? (
        <ModalFooterActions layout="confirm">
          <Button
            variant="danger"
            label={t("modal.settings.discard_confirm_action")}
            onPress={onClose}
          />
          <Button
            variant="ghost"
            label={t("modal.settings.discard_keep_editing")}
            onPress={dismissFooterConfirm}
          />
        </ModalFooterActions>
      ) : (
        <ModalFooterActions layout="confirm">
          <Button
            variant="primary"
            label={
              saveConfirmOpen ? t("modal.settings.save_confirm_action") : t("modal.settings.save")
            }
            disabled={!saveConfirmOpen && saveBlocked}
            onPress={saveConfirmOpen ? commitSave : handleSaveClick}
          />
          {saveConfirmOpen ? (
            <Button
              variant="ghost"
              label={t("modal.settings.save_cancel")}
              onPress={dismissFooterConfirm}
            />
          ) : null}
        </ModalFooterActions>
      )}
    </View>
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
      <View style={styles.content} {...dismissConfirmOnBodyTap}>
        <View style={styles.fields}>
          <FieldHint>{t("modal.app_settings.section.groups_intro")}</FieldHint>
          <View style={styles.fieldGroup}>
            <FieldLabel>{t("modal.app_settings.field.new_group_name")}</FieldLabel>
            <FieldHint>{t("modal.app_settings.field.new_group_name_help")}</FieldHint>
            <ThemedInput
              ref={nameRef}
              value={newGroupName}
              maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
              autoCorrect={false}
              spellCheck={false}
              onChangeText={(name) => {
                setNewGroupName(name);
                edited();
              }}
              placeholder={t("vault.group.create.name_label")}
            />
            <DisplayNameFieldError name={newGroupName} allowEmpty />
          </View>
          <View style={styles.fieldGroup}>
            <FieldLabel>{t("vault.group.create.vaults")}</FieldLabel>
            <FieldHint>{t("vault.group.create.vaults_help")}</FieldHint>
            <GroupedVaultPicker
              vaults={vaults}
              groups={groups}
              includeHidden={includeHidden}
              selectedIds={groupedVaultIds}
              onToggle={(vaultId) => {
                setGroupedVaultIds((current) =>
                  current.includes(vaultId)
                    ? current.filter((id) => id !== vaultId)
                    : [...current, vaultId],
                );
                edited();
              }}
            />
          </View>
          <SwitchRow
            label={t("vault.group.settings.hidden")}
            hint={t("vault.group.settings.hidden_help")}
            value={hidden}
            onValueChange={(next) => {
              setHidden(next);
              edited();
            }}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.sm, paddingBottom: spacing.sm },
  fields: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
  footerCol: { gap: spacing.md },
});
