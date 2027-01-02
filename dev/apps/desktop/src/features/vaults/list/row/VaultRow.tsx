import { useMemo, useRef } from "react";
import { Icon } from "@/components/icons";
import { ElapsedTime, rowMenuEvents } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  VAULT_ROW_DENSITY,
  VAULT_ROW_MIN_PADDING_Y,
  vaultDisplayLetters,
  vaultRowHeight,
  vaultRowWhen,
  vaultRowButtonTwoStep,
  vaultRowChrome,
  vaultRowClickLabelKey,
  vaultRowPresentation,
  vaultRowWorkClock,
  type VaultListViewMode,
  type PlainRecordForget,
  type VaultListItem,
  type VaultSettingsAreaId,
} from "@upriv/shared";
import { useRowArming } from "@upriv/shared/react";
import type { VaultPipelineListStatus } from "./VaultList";
import { vaultToneIconClass, vaultToneRowClass } from "@/theme";
import { useElementWidth } from "@/hooks/useElementWidth";
import { vaultListDropOverClass } from "../lib/dropOverClass";
import { vaultListDropKeyProps } from "../lib/listDropKey";
import { VaultBackupsFollowLine } from "./VaultBackupsFollowLine";
import { VaultDragHandle } from "./VaultDragHandle";
import { VaultFileManagerIndicator } from "./VaultFileManagerIndicator";
import { VaultHiddenIndicator } from "./VaultHiddenIndicator";
import { VaultLastOpenedIndicator } from "./VaultLastOpenedIndicator";
import { VaultPlainRecordLine } from "./VaultPlainRecordLine";
import { VaultPlaintextIndicator } from "./VaultPlaintextIndicator";
import { VaultLockButton } from "./VaultLockButton";
import { VaultRowActions } from "./VaultRowActions";
import { VaultStatusBadge } from "./VaultStatusBadge";
import { vaultRowDensityClass } from "../lib/vaultListView";
import { runVaultRowClick } from "./vaultRowClick";
import type { VaultListPointerDragHandlers } from "./vaultListPointerDrag";
import { useAppSettingsContext } from "@/features/app/settings";

interface VaultRowProps {
  vault: VaultListItem;
  dropKey: string;
  pipelineListStatus?: VaultPipelineListStatus;
  viewMode: VaultListViewMode;
  dragDisabled: boolean;
  dragHandleLabel?: string;
  isDragging: boolean;
  isDragOver: boolean;
  isDropBlocked?: boolean;
  isReorderActive: boolean;
  pointerDrag: VaultListPointerDragHandlers;
  onOpenBackups: (vaultId: string) => void;
  onOpenVaultInfo: (vaultId: string) => void;
  onOpenSettings: (vaultId: string, area: VaultSettingsAreaId) => void;
  onOpenDelete: (vaultId: string) => void;
  onOpenResetWorkspace: (vaultId: string) => void;
  onExportVault: (vault: VaultListItem) => void;
  onOpenDataFolder: () => void;
  onOpenImportInto: (vaultId: string) => void;
  onOpenFileManager: (vault: VaultListItem) => void;
  onLockVault: (vault: VaultListItem) => void;
  onUnlockVault: (vault: VaultListItem) => void;
  onCloseNow: (vault: VaultListItem) => void;
  /** Stop the work the row shows, or cancel its waiting delete. */
  onStopWork: (vault: VaultListItem) => void;
  /**
   * Continue (`now` false) or Delete now (`now` true): a delete of the vault
   * that did not finish, or the delete of the vault or of its backups that runs.
   */
  onDeleteWork: (vault: VaultListItem, now: boolean) => void;
  /** Stop the move of a renamed vault's folders of backups. */
  onStopBackupsFollow: (vaultId: string) => void;
  /** Check a plain-text folder on record again. */
  onPlainRecordRetry: () => void;
  /** Forget a plain-text folder on record. */
  onPlainRecordForget: (vault: VaultListItem, forget: PlainRecordForget) => void;
}

function listWidthEstimate(): number {
  if (typeof window === "undefined") return 900;
  return Math.min(window.innerWidth, 900) - 48;
}

export function VaultRow({
  vault,
  dropKey,
  pipelineListStatus = {},
  viewMode,
  dragDisabled,
  dragHandleLabel,
  isDragging,
  isDragOver,
  isDropBlocked = false,
  isReorderActive,
  pointerDrag,
  onOpenBackups,
  onOpenVaultInfo,
  onOpenSettings,
  onOpenDelete,
  onOpenResetWorkspace,
  onExportVault,
  onOpenDataFolder,
  onOpenImportInto,
  onOpenFileManager,
  onLockVault,
  onUnlockVault,
  onCloseNow,
  onStopWork,
  onDeleteWork,
  onStopBackupsFollow,
  onPlainRecordRetry,
  onPlainRecordForget,
}: VaultRowProps) {
  const { t, dateFormat } = useTranslation();
  const { settings: appSettings } = useAppSettingsContext();
  const { tone, labelKey, work, controls, role, click, resumeUnlock, armingKey } =
    vaultRowPresentation(vault, pipelineListStatus);
  const dragHeld = controls.dragBlocked;
  const isLastOpened = appSettings.ui.last_opened_vault.trim() === vault.id;
  const density =
    viewMode === "blocks" ? vaultRowDensityClass.default : vaultRowDensityClass[viewMode];
  const rowBox = {
    minHeight: vaultRowHeight(VAULT_ROW_DENSITY[viewMode === "blocks" ? "default" : viewMode]),
    paddingBlock: VAULT_ROW_MIN_PADDING_Y,
  };
  const articleRef = useRef<HTMLElement>(null);
  const estimatedWidth = useMemo(listWidthEstimate, []);
  const rowWidth = useElementWidth(articleRef, estimatedWidth);
  // One line at every width: a narrow row drops the name circle and the
  // button labels, writes its status and date smaller, and the name truncates.
  const comfortable = vaultRowChrome(rowWidth) === "comfortable";
  const partsGap = comfortable ? "gap-3" : "gap-1";
  const when = vaultRowWhen(vault, dateFormat, t, !comfortable);
  const arming = useRowArming(vault.id, armingKey, vaultRowButtonTwoStep(role, appSettings.ui));

  const activateRow = () => {
    if (isReorderActive || isDragging || click === null) return;
    runVaultRowClick(click, vault, {
      onOpenFileManager,
      onUnlockVault,
      onOpenSettings,
      onExportVault,
      onOpenDataFolder,
      onOpenImportInto,
      onOpenBackups,
      onOpenDelete,
      pressUnlock: arming.press,
    });
  };
  const rowLabelKey = vaultRowClickLabelKey(click);

  return (
    <article
      {...rowMenuEvents}
      ref={articleRef}
      {...vaultListDropKeyProps(dropKey)}
      className={[
        "vault-row relative z-0 flex min-w-0 w-full flex-row items-center justify-between overflow-visible rounded-xl transition-[opacity,box-shadow,background-color]",
        comfortable ? "gap-3 pr-4" : "gap-1 pr-2",
        dragDisabled ? "pl-4" : comfortable ? "pl-2" : "pl-0",
        vaultToneRowClass[tone],
        rowLabelKey ? "cursor-pointer" : "",
        isDragging ? "opacity-45" : "",
        vaultListDropOverClass(isDragOver, isDropBlocked),
      ]
        .filter(Boolean)
        .join(" ")}
      style={rowBox}
      onClick={rowLabelKey ? activateRow : undefined}
      onKeyDown={(event) => {
        if (!rowLabelKey) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activateRow();
        }
      }}
      role={rowLabelKey ? "button" : undefined}
      tabIndex={rowLabelKey ? 0 : undefined}
      aria-label={rowLabelKey ? t(rowLabelKey) : undefined}
    >
      <div className={["flex min-w-0 flex-1 items-center", partsGap].join(" ")}>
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
        <div className={["flex min-w-0 flex-1 items-center", partsGap].join(" ")}>
          {comfortable ? (
            <div
              className={[
                "flex shrink-0 items-center justify-center rounded-full",
                density.icon,
                vaultToneIconClass[tone],
              ].join(" ")}
              aria-hidden
            >
              <span className={density.letters}>{vaultDisplayLetters(vault.displayName)}</span>
            </div>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h3
              className={[
                "flex min-w-0 items-center gap-2 font-semibold text-on-surface",
                density.title,
              ].join(" ")}
            >
              <span className="truncate" title={vault.displayName}>
                {vault.displayName}
              </span>
              <span className="flex shrink-0 items-center gap-2 empty:hidden">
                <VaultPlaintextIndicator storageMode={vault.storageMode} />
                <VaultLastOpenedIndicator active={isLastOpened} />
                <VaultFileManagerIndicator vaultId={vault.id} />
                <VaultHiddenIndicator hidden={vault.hidden} />
              </span>
            </h3>
            <div
              className={[
                "flex min-w-0 flex-wrap items-center gap-y-0.5",
                comfortable ? "gap-x-2" : "gap-x-1",
              ].join(" ")}
            >
              <VaultStatusBadge tone={tone} labelKey={labelKey} narrow={!comfortable} />
              <ElapsedTime
                startedAt={vaultRowWorkClock(work)}
                layout="inline"
                fallback={
                  <span
                    className={[
                      "flex min-w-0 items-center gap-1 text-on-surface-variant",
                      comfortable ? "text-xs" : "text-[10px]",
                    ].join(" ")}
                    title={when.label}
                  >
                    {when.unexpected ? (
                      <Icon name="warning" size={12} className="shrink-0 text-on-surface-variant" />
                    ) : null}
                    <span className="min-w-0 truncate">{when.text}</span>
                  </span>
                }
              />
            </div>
            <VaultBackupsFollowLine
              work={pipelineListStatus.backupsFollowing?.get(vault.id)}
              onStop={() => onStopBackupsFollow(vault.id)}
            />
            <VaultPlainRecordLine
              vault={vault}
              onRetry={onPlainRecordRetry}
              onForget={onPlainRecordForget}
            />
          </div>
        </div>
      </div>

      <div
        className={["flex shrink-0 items-center justify-end", comfortable ? "gap-3" : "gap-2"].join(
          " ",
        )}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <VaultRowActions
          vault={vault}
          pipelineListStatus={pipelineListStatus}
          includeLockAction={false}
          narrow={!comfortable}
          onOpenBackups={onOpenBackups}
          onOpenVaultInfo={onOpenVaultInfo}
          onOpenSettings={onOpenSettings}
          onOpenDelete={onOpenDelete}
          onOpenResetWorkspace={onOpenResetWorkspace}
          onExportVault={onExportVault}
          onOpenImportInto={onOpenImportInto}
          onOpenFileManager={onOpenFileManager}
          onLockVault={onLockVault}
          onUnlockVault={onUnlockVault}
          onCloseNow={onCloseNow}
          onDeleteWork={onDeleteWork}
        />
        <VaultLockButton
          statusLabelKey={labelKey}
          vaultId={vault.id}
          role={role}
          armed={arming.armed}
          press={arming.press}
          appearance={comfortable ? "label" : "icon"}
          resumeUnlock={resumeUnlock}
          onLock={() => onLockVault(vault)}
          onUnlock={() => onUnlockVault(vault)}
          onStop={() => onStopWork(vault)}
          onContinueDelete={() => onDeleteWork(vault, false)}
        />
      </div>
    </article>
  );
}
