import { useId, useState, type ReactNode } from "react";
import {
  BACKUP_DELETE_STATE_I18N,
  backupNameMaxChars,
  fitBackupName,
  formatBytes,
  formatIsoDate,
  type BackupNameRoom,
  type QueuedBackupState,
  type VaultBackupEntry,
} from "@upriv/shared";
import type { BackupPanelKind } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { useRevealFolder } from "@/components/RevealPathButton";
import { settingsControlClass } from "@/components/settings";
import {
  Button,
  DropdownMenu,
  IconButton,
  rowMenuEvents,
  type DropdownMenuItem,
} from "@/components/ui";
import { useRevealWhen } from "@/hooks/useRevealWhen";
import { useTranslation } from "@/i18n";

/** What works on a backup now, for the list that owns it. */
export type BackupWork = "export" | "move";

export const backupCheckboxClass =
  "h-4 w-4 shrink-0 rounded border-outline-variant/50 bg-surface-container-high text-accent focus:ring-accent/40 disabled:opacity-40";

interface BackupRowProps {
  entry: VaultBackupEntry;
  checked: boolean;
  /** A panel acts on the selection, which stays as it is meanwhile. */
  selectionLocked: boolean;
  /** Omitted when the list has a single entry: no checkbox. */
  onToggleSelected?: () => void;
  /** The running export or move of this backup: nothing else changes it until that ends. */
  work: BackupWork | null;
  /** A delete in the queue covers this backup: it is deleting or waits, and nothing else touches it. */
  queued: QueuedBackupState | null;
  /** A pin, a rename, or a forget is running. */
  busy: boolean;
  /** Deleting backups is allowed now. */
  deleteAllowed: boolean;
  /** Its folder answers, so Open folder can show it. */
  folderAnswers: boolean;
  /** A folder of this device's lists can take it; without one, Move is disabled. */
  movable: boolean;
  /** The panel open for this backup. */
  openPanel: BackupPanelKind | null;
  /** Open this panel for this backup, or close it when it is the open one. */
  onPanel: (kind: BackupPanelKind) => void;
  /** Under the row: its panel, or its running export or move. */
  panel: ReactNode;
  onCreateVault?: () => void;
  /** Absent for a pinned backup. */
  onPin?: () => void;
}

/**
 * One backup on one line, its name truncated: the pin that keeps a rotating
 * one, then its other actions in one ⋯ menu (Create vault, Rename, Move,
 * Export, Open folder, Delete), always last.
 */
export function BackupRow({
  entry,
  checked,
  selectionLocked,
  onToggleSelected,
  work,
  queued,
  busy,
  deleteAllowed,
  folderAnswers,
  movable,
  openPanel,
  onPanel,
  panel,
  onCreateVault,
  onPin,
}: BackupRowProps) {
  const { dateFormat, t } = useTranslation();
  const reveal = useRevealFolder();
  const checkboxId = useId();
  const title = entry.name || entry.fileName;
  const location = folderAnswers ? reveal.locate(entry.path) : null;
  const deleting = queued !== null;
  const held = busy || work !== null || deleting;
  const items: DropdownMenuItem[] = [
    ...(onCreateVault
      ? [
          {
            id: "create",
            label: t("action.create_vault_from_backup"),
            icon: <Icon name="add" size={16} />,
            disabled: busy || deleting || work === "move",
            onSelect: onCreateVault,
          },
        ]
      : []),
    {
      id: "rename",
      label: t("modal.backup.rename"),
      icon: <Icon name="pencil" size={16} />,
      checked: openPanel === "rename",
      disabled: held,
      onSelect: () => onPanel("rename"),
    },
    {
      id: "move",
      label: t("modal.backup.move"),
      icon: <Icon name="folder" size={16} />,
      checked: openPanel === "move",
      disabled: held || !movable,
      onSelect: () => onPanel("move"),
    },
    {
      id: "export",
      label: t("modal.backup.export"),
      icon: <Icon name="download" size={16} />,
      checked: openPanel === "export",
      disabled: held,
      onSelect: () => onPanel("export"),
    },
    ...(location
      ? [
          {
            id: "open",
            label: t("action.open_folder"),
            icon: <Icon name="file-manager" size={16} />,
            onSelect: () => void reveal.open(location),
          },
        ]
      : []),
    {
      id: "delete",
      label: t("action.delete"),
      icon: <Icon name="trash" size={16} />,
      danger: true,
      more: true,
      checked: openPanel === "delete",
      disabled: held || !deleteAllowed,
      onSelect: () => onPanel("delete"),
    },
  ];
  const panelRef = useRevealWhen<HTMLDivElement>(Boolean(panel));

  return (
    <li
      {...rowMenuEvents}
      className={[
        "rounded-xl border bg-surface-container-high/50 transition-colors",
        checked ? "border-accent/40" : "border-transparent hover:bg-surface-container-high",
      ].join(" ")}
    >
      <div
        className={[
          "flex min-h-14 items-center gap-3 py-3 pl-4 pr-2 sm:py-3.5 sm:pr-3",
          deleting ? "opacity-60" : "",
        ].join(" ")}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {onToggleSelected ? (
            <input
              id={checkboxId}
              type="checkbox"
              checked={checked}
              disabled={selectionLocked || deleting}
              onChange={onToggleSelected}
              className={backupCheckboxClass}
            />
          ) : null}
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-container-highest text-on-surface-variant">
            <Icon name="archive" size={18} />
          </div>
          <label
            htmlFor={onToggleSelected ? checkboxId : undefined}
            className={[
              "min-w-0 flex-1 select-none",
              selectionLocked || !onToggleSelected ? "cursor-default" : "cursor-pointer",
            ].join(" ")}
          >
            <p
              title={entry.fileName}
              className={[
                "truncate text-xs text-on-surface sm:text-sm",
                entry.name ? "font-medium" : "font-mono",
              ].join(" ")}
            >
              {title}
            </p>
            <p className="mt-0.5 flex min-w-0 items-center text-xs text-on-surface-variant">
              <span className="shrink-0 whitespace-nowrap">
                {formatIsoDate(entry.createdAt, dateFormat)}
              </span>
              <span aria-hidden className="mx-1.5 shrink-0">
                ·
              </span>
              <span className="shrink-0 whitespace-nowrap font-mono">
                {formatBytes(entry.sizeBytes)}
              </span>
              {entry.vaultId ? (
                <>
                  <span aria-hidden className="mx-1.5 shrink-0">
                    ·
                  </span>
                  <span title={entry.vaultId} className="min-w-0 truncate font-mono">
                    {entry.vaultId}
                  </span>
                </>
              ) : null}
            </p>
            {entry.weakerUnlock ? (
              <p className="mt-0.5 text-xs text-vault-recovery">
                {t("modal.backup.weaker_unlock")}
              </p>
            ) : entry.strongerUnlock ? (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t("modal.backup.stronger_unlock")}
              </p>
            ) : null}
            {entry.differentPassword ? (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t("modal.backup.different_password")}
              </p>
            ) : null}
            {entry.onRecord ? null : (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t("modal.backup.not_on_record")}
              </p>
            )}
            {queued ? (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t(BACKUP_DELETE_STATE_I18N[queued])}
              </p>
            ) : null}
          </label>
        </div>
        <div className="flex shrink-0 items-center justify-end">
          {onPin ? (
            <IconButton
              label={t("modal.backup.pin")}
              size="row"
              variant="row-action"
              disabled={held}
              onClick={onPin}
            >
              <Icon name="pin" size={18} />
            </IconButton>
          ) : null}
          <DropdownMenu
            label={title}
            aboveModal
            trigger={
              <IconButton
                data-row-menu-trigger
                label={t("action.row_options", { name: title })}
                size="row"
                variant="row-action"
              >
                <Icon name="more-horizontal" size={18} />
              </IconButton>
            }
            items={items}
          />
        </div>
      </div>
      {reveal.toast}
      {panel ? (
        <div ref={panelRef} className="border-t border-outline-variant/20 px-4 py-3">
          {panel}
        </div>
      ) : null}
    </li>
  );
}

/**
 * A backup's name: naming it pins it, an empty name takes the name away. The
 * field stops taking characters where the name would not fit its file name
 * (`fitBackupName`).
 */
export function BackupRenameEditor({
  initial,
  room,
  busy,
  onSave,
  onCancel,
}: {
  initial: string;
  room: BackupNameRoom | null;
  busy: boolean;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const [name, setName] = useState(initial);
  const unchanged = name.trim() === initial;
  const max = backupNameMaxChars(room);
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!unchanged && !busy) onSave(name);
      }}
    >
      <label htmlFor={inputId} className="block text-xs font-medium text-on-surface">
        {t("modal.backup.rename_label")}
      </label>
      <input
        id={inputId}
        type="text"
        value={name}
        autoFocus
        onChange={(event) => setName(fitBackupName(name, event.target.value, room))}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          }
        }}
        className={settingsControlClass}
      />
      <p className="text-xs text-on-surface-variant">
        {max > 0
          ? t("modal.backup.rename_hint", { max: String(max) })
          : t("modal.backup.rename_no_room")}
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("action.cancel")}
        </Button>
        <Button type="submit" variant="secondary" size="sm" disabled={unchanged || busy}>
          {t("modal.backup.rename_save")}
        </Button>
      </div>
    </form>
  );
}
