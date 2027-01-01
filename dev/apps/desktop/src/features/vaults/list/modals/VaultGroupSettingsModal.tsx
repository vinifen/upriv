import { useId } from "react";
import {
  PolicyRadioOption,
  SettingsField,
  SettingsFormGrid,
  IntegerInput,
  settingsControlClass,
  DisplayNameFieldError,
  VaultSettingsSection,
} from "@/components/settings";
import { Icon } from "@/components/icons";
import { Modal, SaveFooter, SavingFields, SwitchRow } from "@/components/ui";
import { useGroupSettingsDraft, type GroupSettingsDraftOptions } from "@upriv/shared/react";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  GROUPED_VAULT_SORT_MODES,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  validateDisplayName,
  SORT_DIRECTION_ICON,
  SORT_MODE_ICON,
  type VaultGroup,
  type VaultListItem,
  type VaultListSortDirection,
} from "@upriv/shared";
import { GroupedVaultPicker } from "./GroupedVaultPicker";

const GROUPED_SORT_DIRS: VaultListSortDirection[] = ["asc", "desc"];

interface VaultGroupSettingsModalProps extends Pick<
  GroupSettingsDraftOptions,
  "groupId" | "group" | "onClose" | "onSave" | "onNotice" | "onTimeout"
> {
  vaults: VaultListItem[];
  groups: VaultGroup[];
  includeHidden: boolean;
}

/** Group settings, the first entry of the group's Settings menu; Delete group is its last. */
export function VaultGroupSettingsModal({
  vaults,
  groups,
  includeHidden,
  ...window
}: VaultGroupSettingsModalProps) {
  const { group } = window;
  const { t } = useTranslation();
  const { reportDataFolderIntegrityFailure } = useAppSettingsContext();
  const nameId = useId();
  const orderId = useId();
  const sortModeId = useId();
  const sortDirId = useId();
  const { draft, patch, toggleVault, save, question, canSave, submit } = useGroupSettingsDraft({
    ...window,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) => desktopErrorI18nKey(error, "error.settings_save_failed"),
  });

  if (!group || !draft) return null;

  return (
    <Modal
      open
      title={t("vault.group.settings.title")}
      titleIcon="layers"
      contextTitle={group.displayName}
      onClose={question.requestClose}
      panelClassName="max-w-3xl"
      footer={<SaveFooter save={save} question={question} canSave={canSave} onSave={submit} />}
    >
      <SavingFields saving={save.busy} slow={save.slow} question={question}>
        <VaultSettingsSection title={t("vault.group.settings.section_general")} defaultOpen>
          <SettingsFormGrid>
            <SettingsField label={t("vault.group.settings.rename")} htmlFor={nameId}>
              <input
                id={nameId}
                className={settingsControlClass}
                value={draft.displayName}
                maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={validateDisplayName(draft.displayName) ? true : undefined}
                onChange={(event) => patch({ displayName: event.target.value })}
              />
              <DisplayNameFieldError name={draft.displayName} />
            </SettingsField>
            <SettingsField
              label={t("vault.group.settings.order")}
              hint={t("vault.group.settings.order_help")}
              htmlFor={orderId}
            >
              <IntegerInput
                id={orderId}
                min={0}
                value={draft.order}
                onChange={(order) => patch({ order })}
                className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
              />
            </SettingsField>
            <SettingsField
              label={t("vault.list.sort.by_label")}
              hint={t("vault.group.settings.vault_sort_help")}
            >
              <div
                role="radiogroup"
                aria-label={t("vault.list.sort.by_label")}
                className="grid gap-2"
              >
                {GROUPED_VAULT_SORT_MODES.map((mode) => (
                  <PolicyRadioOption
                    key={mode}
                    groupName={sortModeId}
                    value={mode}
                    checked={draft.vaultSort === mode}
                    title={t(`vault.list.sort.mode.${mode}`)}
                    icon={
                      <Icon
                        name={SORT_MODE_ICON[mode]}
                        size={18}
                        className="text-on-surface-variant"
                      />
                    }
                    badge={mode === "order" ? "default" : undefined}
                    onSelect={() => patch({ vaultSort: mode })}
                  />
                ))}
              </div>
            </SettingsField>
            <SettingsField label={t("vault.list.sort.direction_label")}>
              <div
                role="radiogroup"
                aria-label={t("vault.list.sort.direction_label")}
                className="grid gap-2"
              >
                {GROUPED_SORT_DIRS.map((direction) => (
                  <PolicyRadioOption
                    key={direction}
                    groupName={sortDirId}
                    value={direction}
                    checked={draft.vaultSortDirection === direction}
                    title={t(`vault.list.sort.direction.${direction}`)}
                    icon={
                      <Icon
                        name={SORT_DIRECTION_ICON[direction]}
                        size={18}
                        className="text-on-surface-variant"
                      />
                    }
                    badge={direction === "asc" ? "default" : undefined}
                    onSelect={() => patch({ vaultSortDirection: direction })}
                  />
                ))}
              </div>
            </SettingsField>
            <SwitchRow
              checked={draft.hidden}
              onChange={(hidden) => patch({ hidden })}
              label={t("vault.group.settings.hidden")}
              hint={t("vault.group.settings.hidden_help")}
            />
          </SettingsFormGrid>
        </VaultSettingsSection>

        <VaultSettingsSection title={t("vault.group.settings.section_vaults")}>
          <SettingsFormGrid>
            <p className="text-sm text-on-surface-variant">
              {t("vault.group.settings.vaults_help")}
            </p>
            <GroupedVaultPicker
              vaults={vaults}
              groups={groups}
              excludeGroupId={group.id}
              includeHidden={includeHidden}
              selectedIds={draft.vaults}
              onToggle={toggleVault}
            />
          </SettingsFormGrid>
        </VaultSettingsSection>
      </SavingFields>
    </Modal>
  );
}
