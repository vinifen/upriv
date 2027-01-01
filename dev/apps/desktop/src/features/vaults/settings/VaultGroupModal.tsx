import type {
  CreateVaultGroupAssignment,
  VaultGroup,
  VaultListItem,
  VaultSettingsAreaId,
} from "@upriv/shared";
import { VAULT_SETTINGS_MENU_ICON, vaultSettingsAreaTitleKey } from "@upriv/shared";
import { useVaultGroupDraft } from "@upriv/shared/react";
import { VaultSettingsGroupSection } from "@/components/settings";
import { Modal, SaveFooter, SavingFields } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

const AREA: VaultSettingsAreaId = "group";

export interface VaultGroupModalProps {
  /** The vault the window is open for, or `null` while it is closed. */
  vault: VaultListItem | null;
  groups: readonly VaultGroup[];
  onClose: () => void;
  onCommit: (vaultId: string, assignment: CreateVaultGroupAssignment) => Promise<void> | void;
  /** List toast. */
  onNotice: (message: string) => void;
}

/** The Group screen of a vault's settings. */
export function VaultGroupModal({
  vault,
  groups,
  onClose,
  onCommit,
  onNotice,
}: VaultGroupModalProps) {
  const { t } = useTranslation();
  const { settings, showHiddenVaultsSession, reportDataFolderIntegrityFailure } =
    useAppSettingsContext();
  const draft = useVaultGroupDraft({
    vault,
    groups,
    onCommit,
    onClose,
    onNotice,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) => desktopErrorI18nKey(error, "error.settings_save_failed"),
  });
  if (!vault) return null;

  return (
    <Modal
      open
      title={t(vaultSettingsAreaTitleKey(AREA))}
      titleIcon={VAULT_SETTINGS_MENU_ICON[AREA]}
      contextTitle={vault.displayName}
      onClose={draft.question.requestClose}
      panelClassName="max-w-3xl"
      footer={
        <SaveFooter
          save={draft.save}
          question={draft.question}
          canSave={draft.canSave}
          onSave={draft.submit}
        />
      }
    >
      <SavingFields saving={draft.save.busy} slow={draft.save.slow} question={draft.question}>
        <VaultSettingsGroupSection
          groups={groups}
          includeHidden={settings.ui.always_show_hidden_vaults || showHiddenVaultsSession}
          selectedGroupId={draft.groupId}
          newGroupName={draft.newName}
          newNameHint={t("modal.vault_settings.field.group.new_name_help")}
          onSelectedGroupIdChange={draft.chooseGroup}
          onNewGroupNameChange={draft.nameNewGroup}
        />
      </SavingFields>
    </Modal>
  );
}
