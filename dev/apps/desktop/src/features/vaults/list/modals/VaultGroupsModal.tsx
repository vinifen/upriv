import { useId } from "react";
import {
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  liveDisplayNameError,
  type VaultGroup,
  type VaultListItem,
} from "@upriv/shared";
import {
  useCloseOnLostSettings,
  useNewGroupDraft,
  type NewGroupDraftOptions,
} from "@upriv/shared/react";
import {
  DisplayNameFieldError,
  SettingsField,
  SettingsFormGrid,
  settingsControlClass,
} from "@/components/settings";
import { Modal, SaveFooter, SavingFields, SwitchRow } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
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
  const nameId = useId();
  useCloseOnLostSettings(window.open, settingsOnDisk, window.onClose);
  const { draft, patch, toggleVault, save, question, canSave, submit } = useNewGroupDraft({
    ...window,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) => desktopErrorI18nKey(error, "error.settings_save_failed"),
  });

  return (
    <Modal
      open={window.open}
      title={t("app.menu.groups")}
      titleIcon="layers"
      onClose={question.requestClose}
      size="page"
      footer={<SaveFooter save={save} question={question} canSave={canSave} onSave={submit} />}
    >
      <SavingFields saving={save.busy} slow={save.slow} question={question}>
        <SettingsFormGrid>
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.app_settings.section.groups_intro")}
          </p>

          <SettingsField label={t("modal.app_settings.field.new_group_name")} htmlFor={nameId}>
            <input
              id={nameId}
              type="text"
              value={draft.displayName}
              autoFocus
              maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={
                liveDisplayNameError(draft.displayName, { allowEmpty: true }) ? true : undefined
              }
              onChange={(event) => patch({ displayName: event.target.value })}
              className={settingsControlClass}
              placeholder={t("vault.group.create.name_label")}
            />
            <DisplayNameFieldError name={draft.displayName} allowEmpty />
          </SettingsField>

          <div className="space-y-2">
            <p className="font-mono text-xs uppercase tracking-wide text-on-surface-variant">
              {t("vault.group.create.vaults")}
            </p>
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("vault.group.create.vaults_help")}
            </p>
            <GroupedVaultPicker
              vaults={vaults}
              groups={groups}
              includeHidden={includeHidden}
              selectedIds={draft.vaults}
              onToggle={toggleVault}
            />
          </div>

          <SwitchRow
            checked={draft.hidden}
            onChange={(hidden) => patch({ hidden })}
            label={t("vault.group.settings.hidden")}
            hint={t("vault.group.settings.hidden_help")}
          />
        </SettingsFormGrid>
      </SavingFields>
    </Modal>
  );
}
