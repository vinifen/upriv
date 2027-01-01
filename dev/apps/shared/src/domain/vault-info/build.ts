import { DEFAULT_BACKUP_FOLDER, type BackupFolder, type VaultBackupEntry } from "../backups";
import { DELETE_MODE_I18N } from "../delete-mode";
import { deviceName, type DeviceRegistry } from "../device";
import { choiceNameLabel, fixedChoiceLabel } from "../folder-lists";
import { formatBytes } from "../format/bytes";
import { formatIsoDate } from "../format/datetime";
import { vaultLastAccessedLabel } from "../vault-list/lastAccessed";
import {
  loadingField,
  renamedFilesField,
  tooNewFilesField,
  withOpenPath,
  type InfoField,
  type InfoSection,
  type InfoTranslate,
} from "../info";
import { ARGON2_LANES, formatKdfMemory } from "../vault-settings/kdf";
import type { VaultSettings } from "../vault-settings";
import type { VaultKeyStatus } from "../vault/keyChanges";
import type { VaultSession } from "../vault/types";
import {
  idleWarnLeadSeconds,
  resolveVaultListStatus,
  vaultStatusLabelKey,
  type VaultPipelineListStatus,
} from "../vault";
import type { VaultInfoSnapshot } from "./types";

const SESSION_KEYS = {
  open: "modal.info.value.session.open",
  closing: "modal.info.value.session.closing",
  recovery: "modal.info.value.session.recovery",
  deleting: "modal.info.value.session.deleting",
  creating: "modal.info.value.session.creating",
  importing: "modal.info.value.session.importing",
} as const satisfies Record<VaultSession, string>;

const PASSWORD_CHANGE_KEYS = {
  none: "modal.info.value.password_change.none",
  pending: "modal.info.value.password_change.pending",
  unfinished: "modal.info.value.password_change.unfinished",
} as const;

/** The key copies of an open vault's files, from its key status. */
function keyCopiesValue(status: VaultKeyStatus, t: InfoTranslate): string {
  if (status.keyCopiesUpdating) return t("modal.info.value.key_copies.updating");
  return t(
    status.keyCopiesDue ? "modal.info.value.key_copies.due" : "modal.info.value.key_copies.done",
  );
}

const STORAGE_KEYS = {
  encrypted: "modal.storage.option.encrypted",
  plain_text: "modal.storage.option.plain_text",
} as const;

function yesNo(t: InfoTranslate, value: boolean): string {
  return t(value ? "modal.info.value.yes" : "modal.info.value.no");
}

function emptyDash(value: string | undefined | null): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : "—";
}

function countOrDash(value: number | null): string {
  return value == null ? "—" : String(value);
}

function backupTotalBytes(backups: VaultBackupEntry[]): number {
  return backups.reduce((sum, entry) => sum + entry.sizeBytes, 0);
}

function latestBackupName(backups: VaultBackupEntry[]): string {
  const latest = [...backups].sort((a, b) => {
    const byTime = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return byTime !== 0 ? byTime : a.fileName.localeCompare(b.fileName);
  })[0];
  return latest ? latest.fileName : "—";
}

/** A size row: loading while it is measured, then the size (a dash when it did not run). */
function sizeField(id: string, label: string, value: number | null | "measuring"): InfoField {
  return value === "measuring"
    ? loadingField(id, label)
    : { id, label, value: formatBytes(value ?? undefined) };
}

/** A folder of backups, with the device that writes there. */
function backupFolderValue(
  folder: BackupFolder,
  shownPath: (path: string) => string,
  deviceRegistry: DeviceRegistry,
  t: InfoTranslate,
): string {
  const path = shownPath(folder.path);
  return folder.device
    ? `${path} · ${deviceName(folder.device.id, folder.device.system, deviceRegistry, t)}`
    : path;
}

/** `shownPath` names a path core answered: a phone names a folder by where it is. */
export function buildVaultInfoSections(
  snapshot: VaultInfoSnapshot,
  t: InfoTranslate,
  pipeline: VaultPipelineListStatus = {},
  shownPath: (path: string) => string = (path) => path,
): InfoSection[] {
  const {
    vault,
    settings,
    kdf,
    groupName,
    groupHidden,
    backupFolderInUse,
    backupFolders,
    sizes,
    unlockedFolder,
    keyStatus,
    paths,
    quarantinedFiles,
    tooNew,
    dateFormat,
    deviceRegistry,
  } = snapshot;
  const read = settings === "reading" ? null : settings;

  const displayStatus = resolveVaultListStatus(vault, pipeline);
  const fileManagerEligible = displayStatus === "open";

  const identityFields = [
    { id: "display_name", label: t("modal.info.field.display_name"), value: vault.displayName },
    { id: "vault_id", label: t("modal.info.field.vault_id"), value: vault.id },
    {
      id: "display_order",
      label: t("modal.info.field.display_order"),
      value: vault.order != null ? String(vault.order) : "—",
    },
    { id: "group", label: t("modal.info.field.group"), value: emptyDash(groupName) },
    {
      id: "hidden",
      label: t("modal.info.field.hidden"),
      value: yesNo(t, Boolean(vault.hidden)),
    },
    {
      id: "hidden_locked_by_group",
      label: t("modal.info.field.hidden_locked_by_group"),
      value: yesNo(t, groupHidden),
    },
  ];

  const statusFields = [
    {
      id: "display_status",
      label: t("modal.info.field.display_status"),
      value: t(vaultStatusLabelKey(displayStatus, vault.id, pipeline, vault)),
    },
    {
      id: "session",
      label: t("modal.info.field.session"),
      value: vault.session ? t(SESSION_KEYS[vault.session]) : t("modal.info.value.session.none"),
    },
    // A vault in recovery for a cut-off import says when that import began.
    ...(vault.importUnfinished
      ? [
          settings === "reading"
            ? loadingField("import_started_at", t("modal.info.field.import_started_at"))
            : {
                id: "import_started_at",
                label: t("modal.info.field.import_started_at"),
                value: read?.importing?.started_at
                  ? formatIsoDate(read.importing.started_at, dateFormat)
                  : "—",
              },
        ]
      : []),
    {
      id: "storage_mode",
      label: t("modal.info.field.storage_mode"),
      value: t(STORAGE_KEYS[vault.storageMode]),
    },
    {
      id: "last_accessed",
      label: t("modal.info.field.last_accessed"),
      value: vaultLastAccessedLabel(vault, dateFormat),
    },
    {
      id: "last_accessed_at",
      label: t("modal.info.field.last_accessed_at"),
      value: emptyDash(vault.lastAccessedAt),
    },
    {
      id: "file_manager",
      label: t("modal.info.field.file_manager"),
      value: t(fileManagerEligible ? "modal.info.value.eligible" : "modal.info.value.not_eligible"),
    },
  ];

  const storageFields = [
    paths
      ? withOpenPath(
          { id: "store_path", label: t("modal.info.field.store_path"), value: paths.storePath },
          paths.storeOpenPath,
        )
      : loadingField("store_path", t("modal.info.field.store_path")),
    paths
      ? withOpenPath(
          {
            id: "backups_path",
            label: t("modal.info.field.backups_path"),
            value: paths.backupsPath,
          },
          paths.backupsOpenPath,
        )
      : loadingField("backups_path", t("modal.info.field.backups_path")),
    sizeField("store_size", t("modal.info.field.store_size"), sizes.storeBytes),
    sizeField("files_size", t("modal.info.field.files_size"), sizes.filesBytes),
    // Only a vault that keeps unclaimed data shows the row.
    ...(typeof sizes.unclaimedBytes === "number" && sizes.unclaimedBytes > 0
      ? [
          {
            id: "unclaimed_size",
            label: t("modal.info.field.unclaimed_size"),
            value: formatBytes(sizes.unclaimedBytes),
          },
        ]
      : []),
    // Only while something waits for its overwrite.
    ...(sizes.erasing !== null && sizes.erasing !== "measuring" && sizes.erasing.items > 0
      ? [
          {
            id: "erasing",
            label: t("modal.info.field.erasing"),
            value: t("modal.info.value.erasing", {
              count: sizes.erasing.items,
              size: formatBytes(sizes.erasing.bytes),
            }),
          },
        ]
      : []),
    renamedFilesField(quarantinedFiles, t),
    // The vault's own files, and `state.json`, which every vault's work needs.
    tooNewFilesField(
      tooNew.filter((file) => file.vaultId === vault.id || file.file === "state"),
      t,
    ),
  ];

  const cryptoFields = [
    {
      id: "kdf_memory",
      label: t("modal.info.field.kdf_memory"),
      value: kdf ? formatKdfMemory(kdf.memoryMib, dateFormat.locale, t) : "—",
    },
    {
      id: "kdf_passes",
      label: t("modal.info.field.kdf_passes"),
      value: kdf ? String(kdf.passes) : "—",
    },
    {
      id: "kdf_lanes",
      label: t("modal.info.field.kdf_lanes"),
      value: String(ARGON2_LANES),
    },
    settings === "reading"
      ? loadingField("password_changed_at", t("modal.info.field.password_changed_at"))
      : {
          id: "password_changed_at",
          label: t("modal.info.field.password_changed_at"),
          value: read?.security.password_changed_at
            ? formatIsoDate(read.security.password_changed_at, dateFormat)
            : "—",
        },
    {
      id: "key_count",
      label: t("modal.info.field.key_count"),
      value: countOrDash(vault.keyCount && vault.keyCount > 0 ? vault.keyCount : null),
    },
    {
      id: "password_change",
      label: t("modal.info.field.password_change"),
      value: t(PASSWORD_CHANGE_KEYS[vault.passwordChange ?? "none"]),
    },
    // Only an open session knows which files wait and where the key copies stand.
    ...(keyStatus === "reading"
      ? [loadingField("files_waiting", t("modal.info.field.files_waiting"))]
      : keyStatus
        ? [
            {
              id: "files_waiting",
              label: t("modal.info.field.files_waiting"),
              value: String(keyStatus.filesWaiting),
            },
            {
              id: "key_copies",
              label: t("modal.info.field.key_copies"),
              value: keyCopiesValue(keyStatus, t),
            },
          ]
        : []),
  ];

  const unlockedPath = unlockedFolder?.path ?? "";
  const unlockedFields: InfoField[] = [
    unlockedFolder
      ? {
          id: "unlocked_folder_choice",
          label: t("modal.info.field.unlocked_folder_choice"),
          value: choiceNameLabel(unlockedFolder.choice, t),
        }
      : loadingField("unlocked_folder_choice", t("modal.info.field.unlocked_folder_choice")),
    unlockedFolder
      ? withOpenPath(
          {
            id: "unlocked_folder_path",
            label: t("modal.info.field.unlocked_folder_path"),
            value: emptyDash(shownPath(unlockedPath)),
          },
          unlockedPath,
        )
      : loadingField("unlocked_folder_path", t("modal.info.field.unlocked_folder_path")),
    ...(vault.storageMode === "encrypted"
      ? [
          unlockedFolder
            ? {
                id: "unlocked_folder_mounted",
                label: t("modal.info.field.unlocked_folder_mounted"),
                value: yesNo(t, unlockedFolder.mounted),
              }
            : loadingField(
                "unlocked_folder_mounted",
                t("modal.info.field.unlocked_folder_mounted"),
              ),
          ...(settings === "reading"
            ? [
                loadingField(
                  "unlocked_folder_when_encrypted",
                  t("modal.info.field.unlocked_folder_when_encrypted"),
                ),
              ]
            : read
              ? [
                  {
                    id: "unlocked_folder_when_encrypted",
                    label: t("modal.info.field.unlocked_folder_when_encrypted"),
                    value: t(
                      `modal.info.value.encrypted_switch.${read.unlocked_folder.when_encrypted}`,
                    ),
                  },
                ]
              : []),
        ]
      : []),
    ...(settings === "reading"
      ? [
          loadingField(
            "unlocked_folder_confirm_changes",
            t("modal.info.field.unlocked_folder_confirm_changes"),
          ),
        ]
      : read
        ? [
            {
              id: "unlocked_folder_confirm_changes",
              label: t("modal.info.field.unlocked_folder_confirm_changes"),
              value: yesNo(t, read.unlocked_folder.confirm_changes),
            },
          ]
        : []),
  ];

  /** `vault_settings.toml`'s rows, each with its value once the file is read. */
  const settingsRows: { id: string; label: string; value: (settings: VaultSettings) => string }[] =
    [
      ...(vault.storageMode === "plain_text"
        ? [
            {
              id: "plain_files",
              label: t("modal.info.field.plain_files"),
              value: (read: VaultSettings) =>
                t(`modal.info.value.plain_files.${read.storage.plain_files}`),
            },
          ]
        : []),
      {
        id: "backup_enabled",
        label: t("modal.info.field.backup_enabled"),
        value: (read) => yesNo(t, read.backup.enabled),
      },
      {
        id: "backup_when",
        label: t("modal.vault_settings.field.backup.when"),
        value: (read) =>
          t(
            read.backup.skip_unchanged
              ? "modal.vault_settings.option.backup.changed"
              : "modal.vault_settings.option.backup.every_lock",
          ),
      },
      {
        id: "backup_keep_current",
        label: t("modal.vault_settings.field.backup.keep_current"),
        value: (read) => yesNo(t, read.backup.keep_current),
      },
      {
        id: "backup_keep_last",
        label: t("modal.vault_settings.field.backup.keep_last"),
        value: (read) => String(read.backup.keep_last),
      },
      {
        id: "auto_close",
        label: t("modal.info.field.auto_close"),
        value: (read) =>
          read.auto_close.enabled
            ? t("modal.info.value.auto_close_on_warn", {
                minutes: String(read.auto_close.idle_minutes),
                seconds: String(idleWarnLeadSeconds(read.auto_close.idle_minutes)),
              })
            : t("modal.info.value.no"),
      },
      {
        id: "auto_close_when_busy",
        label: t("modal.info.field.auto_close_when_busy"),
        value: (read) =>
          t(`modal.vault_settings.field.auto_close.when_busy.${read.auto_close.when_busy}`),
      },
      {
        id: "clipboard",
        label: t("modal.info.field.clipboard"),
        value: (read) =>
          read.clipboard.enabled
            ? t("modal.info.value.clipboard_timed", {
                minutes: String(read.clipboard.clear_minutes),
              })
            : t("modal.info.value.clipboard_on_lock"),
      },
      {
        id: "file_manager_confirm_suspicious_links",
        label: t("modal.vault_settings.field.file_manager.confirm_suspicious_links"),
        value: (read) => yesNo(t, read.file_manager.confirm_suspicious_links),
      },
      {
        id: "file_manager_confirm_delete",
        label: t("modal.vault_settings.field.file_manager.confirm_delete"),
        value: (read) => yesNo(t, read.file_manager.confirm_delete),
      },
      {
        id: "overwrite",
        label: t("modal.info.field.overwrite"),
        value: (read) => t(DELETE_MODE_I18N[read.security.overwrite].title),
      },
      {
        id: "hide_sizes",
        label: t("modal.info.field.hide_sizes"),
        value: (read) => yesNo(t, read.security.hide_sizes),
      },
    ];
  const settingsFields: InfoField[] =
    settings === "reading"
      ? settingsRows.map((row) => loadingField(row.id, row.label))
      : read
        ? settingsRows.map((row) => ({ id: row.id, label: row.label, value: row.value(read) }))
        : [{ id: "settings_unavailable", label: t("modal.info.field.settings"), value: "—" }];

  const backups = backupFolders?.flatMap(({ listing }) => listing?.entries ?? []) ?? null;
  /** A backups row: loading while the folders are read. */
  const listed = (id: string, label: string, value: (read: VaultBackupEntry[]) => string) =>
    backups ? { id, label, value: value(backups) } : loadingField(id, label);
  const inUseField = (label: string): InfoField => {
    const id = "backup_folder_in_use";
    if (backupFolderInUse === "reading") return loadingField(id, label);
    if (!backupFolderInUse) return { id, label, value: "—" };
    if (backupFolderInUse.folder === DEFAULT_BACKUP_FOLDER) {
      return { id, label, value: fixedChoiceLabel("default", t) };
    }
    const read = backupFolders?.find(({ folder }) => folder.folder === backupFolderInUse.folder);
    const folder = read?.folder ?? backupFolderInUse;
    const value = backupFolderValue(folder, shownPath, deviceRegistry, t);
    return { id, label, value, openPath: folder.path };
  };
  const backupFields: InfoField[] = [
    inUseField(t("modal.info.field.backup_folder_in_use")),
    ...(backupFolders ?? []).flatMap(({ folder, listing }) => {
      const count = listing?.entries.length ?? 0;
      if (count === 0) return [];
      return [
        withOpenPath(
          {
            id: `backup_folder_${folder.folder}`,
            label:
              count === 1
                ? t("modal.info.field.backup_folder_holding_one")
                : t("modal.info.field.backup_folder_holding", { count }),
            value: backupFolderValue(folder, shownPath, deviceRegistry, t),
          },
          folder.path,
        ),
      ];
    }),
    listed("backup_count", t("modal.info.field.backup_count"), (read) => String(read.length)),
    listed("backup_latest", t("modal.info.field.backup_latest"), latestBackupName),
    listed("backup_total_size", t("modal.info.field.backup_total_size"), (read) =>
      formatBytes(backupTotalBytes(read)),
    ),
  ];

  return [
    { id: "identity", title: t("modal.info.section.identity"), fields: identityFields },
    { id: "status", title: t("modal.info.section.status"), fields: statusFields },
    { id: "storage", title: t("modal.info.section.storage"), fields: storageFields },
    {
      id: "unlocked_folder",
      title: t("modal.info.section.unlocked_folder"),
      fields: unlockedFields,
    },
    { id: "crypto", title: t("modal.info.section.crypto"), fields: cryptoFields },
    { id: "settings", title: t("modal.info.section.settings"), fields: settingsFields },
    { id: "backups", title: t("modal.info.section.backups"), fields: backupFields },
  ];
}
