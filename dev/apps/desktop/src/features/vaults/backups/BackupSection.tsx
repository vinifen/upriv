import type { ReactNode } from "react";
import {
  BACKUP_DELETE_STATE_I18N,
  accountMarker,
  deviceName,
  formatBytes,
  type BackupListSection,
  type BackupSectionSelection,
  type QueuedBackupState,
  type VaultBackupDeleting,
  type VaultBackupEntry,
} from "@upriv/shared";
import { useDeviceRegistry } from "@upriv/shared/react";
import { CopyPathButton } from "@/components/CopyPathButton";
import { ListBadge } from "@/components/folder-list";
import { Icon } from "@/components/icons";
import { RevealPathButton } from "@/components/RevealPathButton";
import { VaultSettingsSection } from "@/components/settings";
import { Button, ContentSkeleton, PathLine } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { backupCheckboxClass } from "./BackupRow";

interface BackupSectionProps {
  section: BackupListSection;
  /** What the window calls its folder (`backupFolderTitles`). */
  title: string;
  selection: BackupSectionSelection;
  /** Absent while there is a single backup: row actions cover it. */
  onToggleSection?: () => void;
  /** A panel acts on the selection, which stays as it is meanwhile. */
  selectionLocked: boolean;
  /** The backups a delete in the queue covers, running or waiting. */
  covered: ReadonlyMap<string, QueuedBackupState>;
  /** A pin, a rename, or a forget is running. */
  busy: boolean;
  errorText: (error: unknown, fallback: I18nKey) => string;
  renderRow: (entry: VaultBackupEntry) => ReactNode;
  /** Ask this folder again. */
  onRetry: () => void;
  /** Stop listing this folder, which cannot be reached. */
  onForget: () => void;
}

/**
 * Every backup in one folder, as a collapsible card like the settings
 * sections: the pinned ones, then the rotating ones, then the zips whose
 * delete started there. Its box selects or clears every backup in the folder
 * that no delete covers. The folder answers on its own: until then a skeleton
 * holds the place of its backups, and one that fails says why, with Retry. A
 * folder Upriv no longer writes to is greyed.
 */
export function BackupSection({
  section,
  title,
  selection,
  onToggleSection,
  selectionLocked,
  covered,
  busy,
  errorText,
  renderRow,
  onRetry,
  onForget,
}: BackupSectionProps) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const { status, error, device, path } = section;
  const selectLabel = t("modal.backup.select_section", { section: title });
  const marker = device ? accountMarker(device.system, path) : null;
  const problem =
    error !== null
      ? errorText(error, "modal.backup.folder.load_failed")
      : status !== null && status !== "ok"
        ? [
            t(`folder_list.status.${status}`),
            ...(marker
              ? [
                  t(marker === "media" ? "folder_list.media_hint" : "folder_list.home_hint"),
                  t("folder_list.retry_original"),
                ]
              : []),
          ].join(" ")
        : null;
  return (
    <VaultSettingsSection
      title={title}
      titleBadge={section.inUse ? <ListBadge kind="in_use" /> : null}
      defaultOpen
      aside={
        <>
          {section.answers || section.keys.length > 0 ? (
            <span className="text-xs tabular-nums text-on-surface-variant" aria-hidden>
              {section.keys.length}
            </span>
          ) : null}
          {onToggleSection ? (
            <input
              type="checkbox"
              aria-label={selectLabel}
              title={selectLabel}
              checked={selection === "all"}
              ref={(node) => {
                if (node) node.indeterminate = selection === "some";
              }}
              disabled={selectionLocked}
              onChange={onToggleSection}
              className={backupCheckboxClass}
            />
          ) : null}
        </>
      }
    >
      <div className="flex min-w-0 items-center gap-0.5">
        <PathLine
          path={path}
          className="min-w-0 flex-1 font-mono text-[11px] text-on-surface-variant"
        />
        <CopyPathButton path={path} row />
        {section.answers ? <RevealPathButton path={path} row /> : null}
      </div>
      {device ? (
        <p className="mt-0.5 text-xs text-on-surface-variant">
          {t("modal.backup.folder.written_by", {
            device: deviceName(device.id, device.system, deviceRegistry, t),
          })}
        </p>
      ) : null}
      {section.notInUse ? (
        <p className="mt-1 text-xs leading-relaxed text-on-surface-variant">
          {t("modal.backup.folder.not_in_use")}
        </p>
      ) : null}
      {section.tooNewCount > 0 ? (
        <p className="mt-1 text-xs leading-relaxed text-on-surface-variant">
          {section.tooNewCount === 1
            ? t("modal.backup.too_new_one")
            : t("modal.backup.too_new", { count: section.tooNewCount })}
        </p>
      ) : null}
      {section.unreadableCount > 0 ? (
        <p className="mt-1 text-xs leading-relaxed text-on-surface-variant">
          {section.unreadableCount === 1
            ? t("modal.backup.unreadable_one")
            : t("modal.backup.unreadable", { count: section.unreadableCount })}
        </p>
      ) : null}
      {problem !== null ? (
        <div className="mt-2 rounded-lg border border-outline-variant/30 px-3 py-2">
          <p className="text-sm text-on-error-container" role="alert">
            {problem}
          </p>
          {section.forgettable ? (
            <p className="mt-0.5 text-xs text-on-surface-variant">
              {t("modal.backup.folder.forget_hint")}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            {section.forgettable ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={onForget}>
                {t("modal.backup.folder.forget")}
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || section.reading}
              onClick={onRetry}
            >
              {t("action.retry")}
            </Button>
          </div>
        </div>
      ) : status === null ? (
        <ContentSkeleton label={t("modal.backup.loading")} />
      ) : null}
      <div className={["mt-2 space-y-4", section.notInUse ? "opacity-75" : ""].join(" ")}>
        {section.groups.map((group) => (
          <div key={group.pinned ? "pinned" : "rotating"} className="space-y-2">
            <div className="min-w-0">
              <h4 className="text-sm font-medium text-on-surface">
                {t(group.pinned ? "modal.backup.section.pinned" : "modal.backup.section.rotating")}
              </h4>
              <p className="mt-0.5 text-xs leading-relaxed text-on-surface-variant">
                {t(
                  group.pinned
                    ? "modal.backup.section.pinned_help"
                    : "modal.backup.section.rotating_help",
                )}
              </p>
            </div>
            <ul className="space-y-2">{group.entries.map(renderRow)}</ul>
          </div>
        ))}
        {section.deleting.length > 0 ? (
          <ul className="space-y-2">
            {section.deleting.map((zip) => (
              <BackupDeletingRow
                key={zip.key}
                zip={zip}
                state={covered.get(zip.key) ?? "unfinished"}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </VaultSettingsSection>
  );
}

/**
 * A zip whose delete started, set aside under its own name: muted, with no
 * action of its own. A delete in the queue covers it, or the notice at the
 * top of the list finishes it.
 */
function BackupDeletingRow({
  zip,
  state,
}: {
  zip: VaultBackupDeleting;
  state: QueuedBackupState | "unfinished";
}) {
  const { t } = useTranslation();
  return (
    <li className="flex min-h-14 items-center gap-3 rounded-xl bg-surface-container-high/50 py-3 pl-4 pr-3 opacity-60">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-container-highest text-on-surface-variant">
        <Icon name="trash" size={18} />
      </div>
      <div className="min-w-0 flex-1">
        <p
          title={zip.fileName}
          className={[
            "truncate text-xs text-on-surface sm:text-sm",
            zip.name ? "font-medium" : "font-mono",
          ].join(" ")}
        >
          {zip.name || zip.fileName}
        </p>
        <p className="mt-0.5 text-xs text-on-surface-variant">
          {t(BACKUP_DELETE_STATE_I18N[state])}
          {zip.sizeBytes > 0 ? (
            <>
              <span aria-hidden className="mx-1.5">
                ·
              </span>
              <span className="font-mono">{formatBytes(zip.sizeBytes)}</span>
            </>
          ) : null}
        </p>
      </div>
    </li>
  );
}
