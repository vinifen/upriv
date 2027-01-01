import type { I18nKey } from "../../i18n/catalog";
import { vaultEditAllowed } from "../edit-policy";
import type { IconName } from "../icons";
import {
  isVaultTooNewHeld,
  resolveVaultListStatus,
  type VaultDisplayStatus,
  type VaultPipelineListStatus,
  type VaultRow,
} from "../vault/types";

/**
 * Screens of the vault settings window. Each has its own footer action: Save,
 * Change password (or Finish), Change unlock effort, or Change storage.
 */
const VAULT_SETTINGS_AREAS = ["general", "group", "password", "kdf", "storage"] as const;

/** The screens whose change takes the vault's password and runs as a job on a closed vault. */
const CLOSED_VAULT_CHANGES = [
  "password",
  "kdf",
  "storage",
] as const satisfies readonly VaultSettingsAreaId[];

export type VaultSettingsAreaId = (typeof VAULT_SETTINGS_AREAS)[number];

export type VaultChangeArea = (typeof CLOSED_VAULT_CHANGES)[number];

export function isVaultChangeArea(area: VaultSettingsAreaId | null): area is VaultChangeArea {
  return (CLOSED_VAULT_CHANGES as readonly (VaultSettingsAreaId | null)[]).includes(area);
}

/**
 * What a vault row's Settings menu can open: the settings screens, Reset
 * workspace while the vault is open, and Delete vault while a delete can start.
 */
export type VaultSettingsMenuEntryId = VaultSettingsAreaId | "reset_workspace" | "delete";

export interface VaultSettingsMenuEntry {
  id: VaultSettingsMenuEntryId;
  /** Waits under the menu's More options row. */
  more: boolean;
}

export const VAULT_SETTINGS_MENU_I18N = {
  general: "modal.vault_settings.area.general",
  password: "modal.vault_settings.area.password",
  kdf: "modal.vault_settings.area.kdf",
  storage: "modal.vault_settings.area.storage",
  group: "modal.vault_settings.area.group",
  reset_workspace: "modal.reset_workspace.title",
  delete: "modal.delete_vault.title",
} as const satisfies Record<VaultSettingsMenuEntryId, I18nKey>;

/** The window's title: the screen's name in the menu, except General, too vague on its own. */
export function vaultSettingsAreaTitleKey(area: VaultSettingsAreaId): I18nKey {
  return area === "general"
    ? "modal.vault_settings.area.general_title"
    : VAULT_SETTINGS_MENU_I18N[area];
}

/**
 * The Settings menu of a vault row. Password, Unlock effort, and Storage need a
 * closed vault (`action.change_password` / `action.change_kdf` /
 * `action.change_storage`). Open, recovery, and a pipeline omit those three
 * entries, whatever the vault's mode.
 * The change already running stays in the menu so that screen can reopen
 * and show its progress. Delete vault is last, and only while a delete can
 * start (`action.delete`: closed or in recovery), so an open vault has none.
 * A vault being deleted offers that window alone, so it can reopen with its
 * progress or Continue. A vault a newer Upriv's file holds offers none.
 * General and any running change or deletion appear immediately. The
 * others wait under More options (`more`).
 */
export function vaultSettingsMenuEntries(
  vault: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): readonly VaultSettingsMenuEntry[] {
  const status = resolveVaultListStatus(vault, pipeline);
  if (isVaultTooNewHeld(vault, status)) return [];
  if (status === "deleting") return [{ id: "delete", more: false }];
  const changesAllowed =
    vaultEditAllowed("action.change_password", vault, pipeline) &&
    vaultEditAllowed("action.change_kdf", vault, pipeline) &&
    vaultEditAllowed("action.change_storage", vault, pipeline);
  const inFlight = pipeline.passwordChangeVaultIds?.includes(vault.id)
    ? "password"
    : pipeline.kdfChangeVaultIds?.includes(vault.id)
      ? "kdf"
      : pipeline.storageChangeVaultIds?.includes(vault.id)
        ? "storage"
        : null;
  const ids: VaultSettingsMenuEntryId[] = VAULT_SETTINGS_AREAS.filter(
    (area) => changesAllowed || !isVaultChangeArea(area) || area === inFlight,
  );
  if (status === "open") ids.push("reset_workspace");
  else if (vaultEditAllowed("action.delete", vault, pipeline)) ids.push("delete");
  return ids.map((id) => ({
    id,
    more: id !== "general" && id !== inFlight,
  }));
}

/** Which row controls are closed for this vault's list status. */
export type VaultRowControls = {
  /** ⋯ menu. Closed for opening, creating, and queued. Open while closing. */
  moreMenuBlocked: boolean;
  /**
   * Settings gear. Open during a password or Unlock effort change, and a delete,
   * so that window can reopen with its progress.
   */
  settingsGearBlocked: boolean;
  /** Settings Save, including a screen that was already open. */
  settingsSaveBlocked: boolean;
  /** Drag handle and the order write. Same statuses as Save: a reorder is a settings write. */
  dragBlocked: boolean;
  /**
   * A file a newer Upriv wrote holds the row (`isVaultTooNewHeld`): its
   * button reads Needs a newer Upriv, More options hold only Info, and the
   * Settings menu is not offered.
   */
  tooNew: boolean;
};

const MORE_MENU_BLOCKED = new Set<VaultDisplayStatus>(["opening", "creating", "queued"]);

const SETTINGS_GEAR_BLOCKED = new Set<VaultDisplayStatus>([
  "opening",
  "creating",
  "importing",
  "queued",
  "closing",
  "exporting",
  "backing_up",
  "recovering",
  "deleting_backups",
]);

/**
 * `vault_settings_save` returns `vault_busy` while export, a backup, a delete
 * of its backups, or a password, Unlock effort, or Storage change holds the
 * vault, and `vault_deleting` once a delete of the vault began. Removing a
 * leftover folder ends with the folder gone, so its folder waits too. An
 * import that fills the vault holds its settings until it ends.
 */
const SETTINGS_WRITE_BLOCKED = new Set<VaultDisplayStatus>([
  "importing",
  "exporting",
  "backing_up",
  "recovering",
  "changing_password",
  "changing_kdf",
  "changing_storage",
  "deleting",
  "deleting_backups",
]);

export function vaultRowControls(
  vault: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): VaultRowControls {
  const status = resolveVaultListStatus(vault, pipeline);
  const moreMenuBlocked = MORE_MENU_BLOCKED.has(status);
  const settingsWriteBlocked = SETTINGS_WRITE_BLOCKED.has(status);
  const settingsGearBlocked = SETTINGS_GEAR_BLOCKED.has(status);
  const settingsSaveBlocked = settingsGearBlocked || settingsWriteBlocked;
  return {
    moreMenuBlocked,
    settingsGearBlocked,
    settingsSaveBlocked,
    dragBlocked: settingsSaveBlocked,
    tooNew: isVaultTooNewHeld(vault, status),
  };
}

/** Glyph names shared by desktop and mobile `Icon` catalogs. */
export const VAULT_SETTINGS_MENU_ICON = {
  general: "settings",
  password: "lock",
  kdf: "cpu",
  storage: "encrypted",
  group: "layers",
  reset_workspace: "refresh",
  delete: "trash",
} as const satisfies Record<VaultSettingsMenuEntryId, IconName>;
