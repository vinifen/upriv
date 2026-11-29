import { ElapsedTime } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  vaultRowControls,
  resolveVaultListStatus,
  isVaultDeleteUnfinished,
  isVaultOpenResumeTarget,
  vaultDisplayLetters,
  vaultLastAccessedLabel,
  vaultRowButtonRole,
  vaultRowButtonTwoStep,
  vaultRowClick,
  vaultRowClickLabelKey,
  vaultRowWorkClock,
  vaultStatusLabelKey,
  type VaultListItem,
  type VaultSettingsAreaId,
} from "@upriv/shared";
import { disarmRowButton, useRowArming } from "@upriv/shared/react";
import { ROW_ARM_ATTR } from "@/hooks/useRowArmingDismiss";
import type { VaultPipelineListStatus } from "./VaultList";
import { vaultStatusIconClass, vaultStatusRowClass } from "@/theme";
import { vaultListDropOverClass } from "../lib/dropOverClass";
import { vaultListDropKeyProps } from "../lib/listDropKey";
import { VaultDragHandle } from "./VaultDragHandle";
import { VaultFileManagerIndicator } from "./VaultFileManagerIndicator";
import { VaultHiddenIndicator } from "./VaultHiddenIndicator";
import { VaultLastOpenedIndicator } from "./VaultLastOpenedIndicator";
import { VaultPlainRecordLine } from "./VaultPlainRecordLine";
import { VaultPlaintextIndicator } from "./VaultPlaintextIndicator";
import { VaultLockButton } from "./VaultLockButton";
import { VaultRowActions } from "./VaultRowActions";
import { VaultStatusBadge } from "./VaultStatusBadge";
import type { VaultListPointerDragHandlers } from "./vaultListPointerDrag";
import { useAppSettingsContext } from "@/features/system/settings";

interface VaultBlockCardProps {
  vault: VaultListItem;
  dropKey: string;
  pipelineListStatus?: VaultPipelineListStatus;
  dragDisabled?: boolean;
  dragHandleLabel?: string;
  isDragging?: boolean;
  isDragOver?: boolean;
  isDropBlocked?: boolean;
  isReorderActive?: boolean;
  pointerDrag: VaultListPointerDragHandlers;
  onOpenBackups: (vaultId: string) => void;
  onOpenNote: (vaultId: string) => void;
  onOpenVaultInfo: (vaultId: string) => void;
  onOpenSettings: (vaultId: string, area: VaultSettingsAreaId) => void;
  onOpenDelete: (vaultId: string) => void;
  onExportVault: (vault: VaultListItem) => void;
  onOpenImportInto: (vaultId: string) => void;
  onOpenFileManager: (vault: VaultListItem) => void;
  onLockVault: (vault: VaultListItem) => void;
  onUnlockVault: (vault: VaultListItem) => void;
  onCloseNow: (vault: VaultListItem) => void;
  /** Stop the work the card shows, or cancel its waiting delete. */
  onStopWork: (vault: VaultListItem) => void;
  /**
   * Continue (`now` false) or Delete now (`now` true): a delete of the vault
   * that did not finish, or the delete of the vault or of its backups that runs.
   */
  onDeleteWork: (vault: VaultListItem, now: boolean) => void;
  /** Check a plain-text folder on record again. */
  onPlainRecordRetry: () => void;
  /** Forget a plain-text folder on record. */
  onPlainRecordForget: (vault: VaultListItem, token: string) => void;
}

export function VaultBlockCard({
  vault,
  dropKey,
  pipelineListStatus = {},
  dragDisabled = true,
  dragHandleLabel,
  isDragging = false,
  isDragOver = false,
  isDropBlocked = false,
  isReorderActive = false,
  pointerDrag,
  onOpenBackups,
  onOpenNote,
  onOpenVaultInfo,
  onOpenSettings,
  onOpenDelete,
  onExportVault,
  onOpenImportInto,
  onOpenFileManager,
  onLockVault,
  onUnlockVault,
  onCloseNow,
  onStopWork,
  onDeleteWork,
  onPlainRecordRetry,
  onPlainRecordForget,
}: VaultBlockCardProps) {
  const { t, locale } = useTranslation();
  const { settings: appSettings } = useAppSettingsContext();
  const status = resolveVaultListStatus(vault, pipelineListStatus);
  const statusLabelKey = vaultStatusLabelKey(status, vault.id, pipelineListStatus, vault);
  const work = pipelineListStatus.rowWork?.[vault.id] ?? null;
  const role = vaultRowButtonRole(status, work, isVaultDeleteUnfinished(vault, pipelineListStatus));
  const arming = useRowArming(vault.id, role, vaultRowButtonTwoStep(role, appSettings.ui));
  const isOpen = status === "open";
  const dragHeld = vaultRowControls(vault, pipelineListStatus).dragBlocked;
  const isLastOpened = appSettings.app.last_opened_vault.trim() === vault.id;

  const resumeOpen = isVaultOpenResumeTarget(status, vault.id, pipelineListStatus);
  const cardClick = vaultRowClick(role, { open: isOpen, resumeOpen });
  const activateCard = () => {
    if (isReorderActive || isDragging || cardClick === null) return;
    if (cardClick === "file_manager") onOpenFileManager(vault);
    else if (cardClick === "resume_unlock") onUnlockVault(vault);
    // The button's own arming: a second press may be needed, and a press just after a role change does nothing.
    else if (role === "stop" || role === "cancel") arming.press(() => onStopWork(vault));
    else arming.press(() => onUnlockVault(vault));
  };
  const cardLabelKey = vaultRowClickLabelKey(role, cardClick);

  return (
    <article
      {...vaultListDropKeyProps(dropKey)}
      {...{ [ROW_ARM_ATTR]: vault.id }}
      className={[
        "vault-row relative z-0 flex min-h-0 min-w-0 w-full flex-col gap-2.5 overflow-visible rounded-xl p-3.5 transition-[opacity,box-shadow,background-color] sm:gap-3 sm:p-4",
        vaultStatusRowClass[status],
        cardLabelKey ? "cursor-pointer" : "",
        isDragging ? "opacity-45" : "",
        vaultListDropOverClass(isDragOver, isDropBlocked),
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={cardLabelKey ? activateCard : undefined}
      onKeyDown={(event) => {
        if (!cardLabelKey) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activateCard();
        }
      }}
      role={cardLabelKey ? "button" : undefined}
      tabIndex={cardLabelKey ? 0 : undefined}
      aria-label={cardLabelKey ? t(cardLabelKey) : undefined}
    >
      <div className="flex min-w-0 items-start gap-2">
        {!dragDisabled ? (
          <VaultDragHandle
            disabled={dragHeld}
            dropKey={dropKey}
            label={dragHandleLabel}
            onPointerDragStart={pointerDrag.onStart}
            onPointerDragMove={pointerDrag.onMove}
            onPointerDragEnd={pointerDrag.onEnd}
            onPointerDragCancel={pointerDrag.onCancel}
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <div
              className={[
                "flex h-9 w-9 shrink-0 items-center justify-center rounded-full sm:h-10 sm:w-10",
                vaultStatusIconClass[status],
              ].join(" ")}
              aria-hidden
            >
              <span className="text-[13px] font-semibold leading-none tracking-tight sm:text-[14px]">
                {vaultDisplayLetters(vault.displayName)}
              </span>
            </div>
            <h3 className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-semibold leading-snug text-on-surface sm:text-base">
              <span className="line-clamp-2 min-w-0 flex-1">{vault.displayName}</span>
              <VaultPlaintextIndicator storageMode={vault.storageMode} size={13} />
              <VaultLastOpenedIndicator active={isLastOpened} size={13} />
              <VaultFileManagerIndicator vaultId={vault.id} size={13} />
              <VaultHiddenIndicator hidden={vault.hidden} size={13} />
            </h3>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <VaultStatusBadge status={status} labelKey={statusLabelKey} />
            <ElapsedTime
              startedAt={vaultRowWorkClock(work)}
              layout="inline"
              fallback={
                <p className="min-w-0 flex-1 text-[11px] leading-snug text-on-surface-variant sm:text-xs">
                  {t("vault.last_accessed", { when: vaultLastAccessedLabel(vault, locale) })}
                </p>
              }
            />
          </div>
          <VaultPlainRecordLine
            vault={vault}
            onRetry={onPlainRecordRetry}
            onForget={onPlainRecordForget}
          />
        </div>
        <div
          className="flex shrink-0 self-stretch"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onPointerDownCapture={() => disarmRowButton()}
        >
          <VaultRowActions
            vault={vault}
            layout="column"
            pipelineListStatus={pipelineListStatus}
            onOpenBackups={onOpenBackups}
            onOpenNote={onOpenNote}
            onOpenVaultInfo={onOpenVaultInfo}
            onOpenSettings={onOpenSettings}
            onOpenDelete={onOpenDelete}
            onExportVault={onExportVault}
            onOpenImportInto={onOpenImportInto}
            onOpenFileManager={onOpenFileManager}
            onCloseNow={onCloseNow}
            onDeleteWork={onDeleteWork}
          />
        </div>
      </div>

      <div
        className="shrink-0"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <VaultLockButton
          vaultId={vault.id}
          status={status}
          role={role}
          armed={arming.armed}
          press={arming.press}
          layout="block"
          resumeUnlock={resumeOpen}
          onLock={() => onLockVault(vault)}
          onUnlock={() => onUnlockVault(vault)}
          onStop={() => onStopWork(vault)}
          onContinueDelete={() => onDeleteWork(vault, false)}
        />
      </div>
    </article>
  );
}
