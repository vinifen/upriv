import { StyleSheet, View } from "react-native";
import { VAULT_DISPLAY_NAME_MAX_LENGTH, type VaultGroup, type VaultListItem } from "@upriv/shared";
import {
  useCloseOnLostSettings,
  useNewGroupDraft,
  type NewGroupDraftOptions,
} from "@upriv/shared/react";
import {
  DisplayNameFieldError,
  FieldHint,
  FieldLabel,
  SwitchRow,
  ThemedInput,
} from "@/components/settings";
import { Modal, SaveFooter, SavingFields } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { spacing } from "@/theme/tokens";
import { GroupedVaultPicker } from "./GroupedVaultPicker";

interface VaultGroupsModalProps extends Pick<
  NewGroupDraftOptions,
  "open" | "onClose" | "onCreate" | "onNotice" | "onTimeout" | "onDirtyChange"
> {
  vaults: VaultListItem[];
  groups: VaultGroup[];
  includeHidden: boolean;
}

/** New group, opened from the list header's gear menu. */
export function VaultGroupsModal({
  vaults,
  groups,
  includeHidden,
  ...window
}: VaultGroupsModalProps) {
  const { t } = useTranslation();
  const { settingsOnDisk, reportDataFolderIntegrityFailure } = useAppSettingsContext();
  useCloseOnLostSettings(window.open, settingsOnDisk, window.onClose);
  const { draft, patch, toggleVault, save, question, canSave, submit } = useNewGroupDraft({
    ...window,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) => mobileErrorI18nKey(error, "error.settings_save_failed"),
  });
  const nameRef = useOpeningFocus(draft.displayName, window.open);

  return (
    <Modal
      open={window.open}
      title={t("app.menu.groups")}
      titleIcon="layers"
      onClose={question.requestClose}
      panelClassName="max-w-3xl"
      footer={<SaveFooter save={save} question={question} canSave={canSave} onSave={submit} />}
    >
      <SavingFields saving={save.busy} slow={save.slow} question={question}>
        <View style={styles.fields}>
          <FieldHint>{t("modal.app_settings.section.groups_intro")}</FieldHint>
          <View style={styles.fieldGroup}>
            <FieldLabel>{t("modal.app_settings.field.new_group_name")}</FieldLabel>
            <ThemedInput
              ref={nameRef}
              value={draft.displayName}
              maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
              autoCorrect={false}
              spellCheck={false}
              onChangeText={(displayName) => patch({ displayName })}
              placeholder={t("vault.group.create.name_label")}
            />
            <DisplayNameFieldError name={draft.displayName} allowEmpty />
          </View>
          <View style={styles.fieldGroup}>
            <FieldLabel>{t("vault.group.create.vaults")}</FieldLabel>
            <FieldHint>{t("vault.group.create.vaults_help")}</FieldHint>
            <GroupedVaultPicker
              vaults={vaults}
              groups={groups}
              includeHidden={includeHidden}
              selectedIds={draft.vaults}
              onToggle={toggleVault}
            />
          </View>
          <SwitchRow
            label={t("vault.group.settings.hidden")}
            hint={t("vault.group.settings.hidden_help")}
            value={draft.hidden}
            onValueChange={(hidden) => patch({ hidden })}
          />
        </View>
      </SavingFields>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fields: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
});
