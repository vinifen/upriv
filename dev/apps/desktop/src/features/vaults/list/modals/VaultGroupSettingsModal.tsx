import { useEffect, useId, useRef, useState } from "react";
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
import { Button, Modal, SwitchRow } from "@/components/ui";
import { useWindowSave } from "@upriv/shared/react";
import { useAppSettingsContext } from "@/features/system/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  GROUPED_VAULT_SORT_MODES,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  validateDisplayName,
  normalizeStoredName,
  SORT_DIRECTION_ICON,
  SORT_MODE_ICON,
  type GroupedVaultSortMode,
  type VaultGroup,
  type VaultListItem,
  type VaultListSortDirection,
} from "@upriv/shared";
import { GroupedVaultPicker } from "./GroupedVaultPicker";

const GROUPED_SORT_DIRS: VaultListSortDirection[] = ["asc", "desc"];

export interface VaultGroupSettingsSavePatch {
  displayName: string;
  order: number;
  vaults: string[];
  vaultSort: GroupedVaultSortMode;
  vaultSortDirection: VaultListSortDirection;
  hidden: boolean;
}

interface VaultGroupSettingsModalProps {
  /** The group the window is open for; it stays set after that group left the list. */
  groupId: string | null;
  group: VaultGroup | null;
  vaults: VaultListItem[];
  groups: VaultGroup[];
  includeHidden?: boolean;
  onClose: () => void;
  onSave: (patch: VaultGroupSettingsSavePatch) => Promise<void>;
  /** List toast. */
  onNotice: (message: string) => void;
  onBusyTimeout?: () => void;
}

/** Group settings, the first entry of the group's Settings menu; Delete group is its last. */
export function VaultGroupSettingsModal({
  groupId,
  group,
  vaults,
  groups,
  includeHidden = false,
  onClose,
  onSave,
  onNotice,
  onBusyTimeout,
}: VaultGroupSettingsModalProps) {
  const { t } = useTranslation();
  const { reportDataFolderIntegrityFailure } = useAppSettingsContext();
  const nameId = useId();
  const orderId = useId();
  const sortModeId = useId();
  const sortDirId = useId();
  const hydratedGroupId = useRef<string | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [order, setOrder] = useState(0);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [vaultSort, setVaultSort] = useState<GroupedVaultSortMode>("order");
  const [vaultSortDirection, setVaultSortDirection] = useState<VaultListSortDirection>("asc");
  const [hidden, setHidden] = useState(false);
  const { busy, failure, run } = useWindowSave({
    windowKey: groupId,
    onClose,
    onNotice,
    onTimeout: onBusyTimeout,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: desktopErrorI18nKey,
  });

  useEffect(() => {
    if (!group) {
      hydratedGroupId.current = null;
      setDisplayName("");
      setOrder(0);
      setMemberIds([]);
      setVaultSort("order");
      setVaultSortDirection("asc");
      setHidden(false);
      return;
    }
    if (hydratedGroupId.current === group.id) return;
    hydratedGroupId.current = group.id;
    setDisplayName(group.displayName);
    setOrder(group.order);
    setMemberIds([...group.vaults]);
    setVaultSort(group.vaultSort);
    setVaultSortDirection(group.vaultSortDirection);
    setHidden(group.hidden);
  }, [group]);

  const validation = validateDisplayName(displayName);
  const canSave = Boolean(group) && !validation && !busy;

  const toggleGroupedVault = (vaultId: string) => {
    setMemberIds((current) =>
      current.includes(vaultId) ? current.filter((id) => id !== vaultId) : [...current, vaultId],
    );
  };

  const save = () => {
    if (!canSave) return;
    const name = normalizeStoredName(displayName);
    run(
      () =>
        onSave({
          displayName: name,
          order,
          vaults: memberIds,
          vaultSort,
          vaultSortDirection,
          hidden,
        }),
      t("toast.group_saved", { name }),
    );
  };

  if (!group) return null;

  return (
    <Modal
      open
      title={t("vault.group.settings.title")}
      titleIcon="layers"
      contextTitle={group.displayName}
      onClose={onClose}
      panelClassName="max-w-3xl"
      footer={
        <div className="space-y-3">
          {failure ? (
            <p role="alert" className="text-sm text-on-error-container">
              {failure}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="md" onClick={onClose}>
              {t("action.cancel")}
            </Button>
            <Button variant="primary" size="md" disabled={!canSave} onClick={save}>
              {t("vault.group.settings.save")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-2">
        <VaultSettingsSection title={t("vault.group.settings.section_general")} defaultOpen>
          <SettingsFormGrid>
            <SettingsField
              label={t("vault.group.settings.rename")}
              htmlFor={nameId}
              disabled={busy}
            >
              <input
                id={nameId}
                className={settingsControlClass}
                value={displayName}
                maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={validateDisplayName(displayName) ? true : undefined}
                onChange={(event) => setDisplayName(event.target.value)}
              />
              <DisplayNameFieldError name={displayName} />
            </SettingsField>
            <SettingsField
              label={t("vault.group.settings.order")}
              hint={t("vault.group.settings.order_help")}
              htmlFor={orderId}
              disabled={busy}
            >
              <IntegerInput
                id={orderId}
                min={0}
                value={order}
                disabled={busy}
                onChange={setOrder}
                className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
              />
            </SettingsField>
            <SettingsField
              label={t("vault.list.sort.by_label")}
              hint={t("vault.group.settings.vault_sort_help")}
              disabled={busy}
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
                    checked={vaultSort === mode}
                    disabled={busy}
                    title={t(`vault.list.sort.mode.${mode}`)}
                    icon={
                      <Icon
                        name={SORT_MODE_ICON[mode]}
                        size={18}
                        className="text-on-surface-variant"
                      />
                    }
                    badge={mode === "order" ? "default" : undefined}
                    onSelect={() => setVaultSort(mode)}
                  />
                ))}
              </div>
            </SettingsField>
            <SettingsField label={t("vault.list.sort.direction_label")} disabled={busy}>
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
                    checked={vaultSortDirection === direction}
                    disabled={busy}
                    title={t(`vault.list.sort.direction.${direction}`)}
                    icon={
                      <Icon
                        name={SORT_DIRECTION_ICON[direction]}
                        size={18}
                        className="text-on-surface-variant"
                      />
                    }
                    badge={direction === "asc" ? "default" : undefined}
                    onSelect={() => setVaultSortDirection(direction)}
                  />
                ))}
              </div>
            </SettingsField>
            <SwitchRow
              checked={hidden}
              onChange={setHidden}
              disabled={busy}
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
              selectedIds={memberIds}
              disabled={busy}
              onToggle={toggleGroupedVault}
            />
          </SettingsFormGrid>
        </VaultSettingsSection>
      </div>
    </Modal>
  );
}
