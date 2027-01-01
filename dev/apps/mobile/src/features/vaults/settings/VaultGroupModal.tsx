import {
  VAULT_SETTINGS_MENU_ICON,
  vaultSettingsAreaTitleKey,
  type VaultSettingsAreaId,
} from "@upriv/shared";
import { useVaultGroupDraft, type VaultGroupDraftOptions } from "@upriv/shared/react";
import { Modal, SaveFooter, SavingFields } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { VaultSettingsGroupSection } from "./vaultSettingsForm";

const AREA: VaultSettingsAreaId = "group";

export type VaultGroupModalProps = Pick<
  VaultGroupDraftOptions,
  "vault" | "groups" | "onCommit" | "onNotice" | "onClose"
>;

/** The Group screen of a vault's settings. */
export function VaultGroupModal(props: VaultGroupModalProps) {
  const { vault, groups } = props;
  const { t } = useTranslation();
  const { settings, showHiddenVaultsSession, reportDataFolderIntegrityFailure } =
    useAppSettingsContext();
  const draft = useVaultGroupDraft({
    ...props,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) => mobileErrorI18nKey(error, "error.settings_save_failed"),
  });
  const { save, question } = draft;
  if (!vault) return null;

  return (
    <Modal
      open
      title={t(vaultSettingsAreaTitleKey(AREA))}
      titleIcon={VAULT_SETTINGS_MENU_ICON[AREA]}
      contextTitle={vault.displayName}
      onClose={question.requestClose}
      panelClassName="max-w-3xl"
      footer={
        <SaveFooter save={save} question={question} canSave={draft.canSave} onSave={draft.submit} />
      }
    >
      <SavingFields saving={save.busy} slow={save.slow} question={question}>
        <VaultSettingsGroupSection
          groups={groups}
          includeHidden={settings.ui.always_show_hidden_vaults || showHiddenVaultsSession}
          selectedGroupId={draft.groupId}
          newGroupName={draft.newName}
          onSelectedGroupIdChange={draft.chooseGroup}
          onNewGroupNameChange={draft.nameNewGroup}
        />
      </SavingFields>
    </Modal>
  );
}
