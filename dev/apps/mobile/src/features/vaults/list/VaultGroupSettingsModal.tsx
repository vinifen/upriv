import { Text } from "react-native";
import {
  GROUPED_VAULT_SORT_MODES,
  SORT_DIRECTION_ICON,
  SORT_MODE_ICON,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  type VaultGroup,
  type VaultListItem,
  type VaultListSortDirection,
} from "@upriv/shared";
import { useGroupSettingsDraft, type GroupSettingsDraftOptions } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import {
  DisplayNameFieldError,
  FieldHint,
  FieldLabel,
  IntegerInput,
  PolicyRadioOption,
  SettingsAccordionSection,
  SwitchRow,
  ThemedInput,
} from "@/components/settings";
import { RadioGroup } from "@/components/settings/settingsFields";
import { Modal, SaveFooter, SavingFields } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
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
  const { colors, typography } = useTheme();
  const { reportDataFolderIntegrityFailure } = useAppSettingsContext();
  const { draft, patch, toggleVault, save, question, canSave, submit } = useGroupSettingsDraft({
    ...window,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) => mobileErrorI18nKey(error, "error.settings_save_failed"),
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
        <SettingsAccordionSection title={t("vault.group.settings.section_general")} defaultOpen>
          <FieldLabel>{t("vault.group.settings.rename")}</FieldLabel>
          <ThemedInput
            value={draft.displayName}
            maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
            autoCorrect={false}
            spellCheck={false}
            onChangeText={(displayName) => patch({ displayName })}
          />
          <DisplayNameFieldError name={draft.displayName} />
          <FieldLabel>{t("vault.group.settings.order")}</FieldLabel>
          <FieldHint>{t("vault.group.settings.order_help")}</FieldHint>
          <IntegerInput min={0} value={draft.order} onChange={(order) => patch({ order })} />
          <FieldLabel>{t("vault.list.sort.by_label")}</FieldLabel>
          <FieldHint>{t("vault.group.settings.vault_sort_help")}</FieldHint>
          <RadioGroup>
            {GROUPED_VAULT_SORT_MODES.map((mode) => (
              <PolicyRadioOption
                key={mode}
                value={mode}
                checked={draft.vaultSort === mode}
                title={t(`vault.list.sort.mode.${mode}`)}
                icon={
                  <Icon name={SORT_MODE_ICON[mode]} size={18} color={colors.onSurfaceVariant} />
                }
                badge={mode === "order" ? "default" : undefined}
                onSelect={() => patch({ vaultSort: mode })}
              />
            ))}
          </RadioGroup>
          <FieldLabel>{t("vault.list.sort.direction_label")}</FieldLabel>
          <RadioGroup>
            {GROUPED_SORT_DIRS.map((direction) => (
              <PolicyRadioOption
                key={direction}
                value={direction}
                checked={draft.vaultSortDirection === direction}
                title={t(`vault.list.sort.direction.${direction}`)}
                icon={
                  <Icon
                    name={SORT_DIRECTION_ICON[direction]}
                    size={18}
                    color={colors.onSurfaceVariant}
                  />
                }
                badge={direction === "asc" ? "default" : undefined}
                onSelect={() => patch({ vaultSortDirection: direction })}
              />
            ))}
          </RadioGroup>
          <SwitchRow
            label={t("vault.group.settings.hidden")}
            hint={t("vault.group.settings.hidden_help")}
            value={draft.hidden}
            onValueChange={(hidden) => patch({ hidden })}
          />
        </SettingsAccordionSection>

        <SettingsAccordionSection title={t("vault.group.settings.section_vaults")}>
          <Text style={typography.caption}>{t("vault.group.settings.vaults_help")}</Text>
          <GroupedVaultPicker
            vaults={vaults}
            groups={groups}
            excludeGroupId={group.id}
            includeHidden={includeHidden}
            selectedIds={draft.vaults}
            onToggle={toggleVault}
          />
        </SettingsAccordionSection>
      </SavingFields>
    </Modal>
  );
}
