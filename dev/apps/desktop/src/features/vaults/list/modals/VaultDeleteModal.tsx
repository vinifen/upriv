import { useId, useState } from "react";
import {
  DEFAULT_DELETE_MODE,
  DELETE_MODE_I18N,
  VAULT_DELETE_HOLD_I18N_KEY,
  VAULT_SETTINGS_MENU_ICON,
  confirmsVaultId,
  isVaultDeleteUnfinished,
  jobStepCopy,
  vaultDeleteHold,
  type DeleteMode,
  type VaultDeleteRequest,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import type { DeleteQueueView } from "@upriv/shared/react";
import { DeleteModeChoice, settingsControlClass } from "@/components/settings";
import { Button, JobProgressBar, Modal, SwitchRow } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { useVaultService } from "@/platform/services";

interface VaultDeleteModalProps {
  /** The vault whose window is open; `null` keeps the window closed. */
  vault: VaultListItem | null;
  pipelineListStatus: VaultPipelineListStatus;
  /** The delete queue, which the list owns. */
  queue: DeleteQueueView;
  onClose: () => void;
  /** Put the delete in the queue, or Continue one that did not finish. False when the queue refuses it. */
  onDelete: (vaultId: string, request: VaultDeleteRequest) => boolean;
  /** Take a waiting delete out of the queue. */
  onCancel: (id: string) => void;
}

/**
 * The Delete vault window, opened from the row's Settings menu. Each opening
 * starts with nothing typed, the vault's Overwriting mode, and the outside
 * backups kept.
 */
export function VaultDeleteModal({ vault, ...props }: VaultDeleteModalProps) {
  if (!vault) return null;
  return <VaultDeleteWindow key={vault.id} vault={vault} {...props} />;
}

/**
 * What a delete removes, how (the vault's Overwriting mode wears In use), and
 * the outside-backups switch, disabled with a line while the vault keeps no
 * backups outside the data folder. The vault ID to type sits with the buttons,
 * in sight however low the screen. A delete waiting its turn says so, with
 * Cancel. While it runs, its step, bar, and elapsed time take their place: it
 * goes on when the window closes, and Delete now in More options ends it early.
 * One that did not finish offers Continue, in the mode it began with.
 */
function VaultDeleteWindow({
  vault,
  pipelineListStatus,
  queue,
  onClose,
  onDelete,
  onCancel,
}: Omit<VaultDeleteModalProps, "vault"> & { vault: VaultListItem }) {
  const { t } = useTranslation();
  const vaultService = useVaultService();
  const confirmId = useId();
  const [confirm, setConfirm] = useState("");
  const inUse = vault.overwrite ?? DEFAULT_DELETE_MODE;
  const [mode, setMode] = useState<DeleteMode>(inUse);
  const [removeOutsideBackups, setRemoveOutsideBackups] = useState(false);
  const hasOutsideBackups = vault.outsideBackups === true;

  const running =
    queue.running?.kind === "vault" && queue.running.vaultId === vault.id ? queue.running : null;
  const waiting =
    queue.waiting.find((item) => item.kind === "vault" && item.vaultId === vault.id) ?? null;
  const unfinished = isVaultDeleteUnfinished(vault, pipelineListStatus);
  const recordedMode = vault.deleteMode ?? DEFAULT_DELETE_MODE;
  // A delete in the queue reads as `deleting` too: the hold is for the form only.
  const hold = running || waiting || unfinished ? null : vaultDeleteHold(vault, pipelineListStatus);
  const canSubmit =
    vaultService.canDeleteVault &&
    (unfinished || (hold === null && confirmsVaultId(confirm, vault.id)));

  const submit = () => {
    if (!canSubmit) return;
    // Continue goes on with the mode and the choice the delete began with.
    const request: VaultDeleteRequest = unfinished
      ? { mode: recordedMode, outsideBackups: false }
      : { mode, outsideBackups: hasOutsideBackups && removeOutsideBackups };
    if (onDelete(vault.id, request)) setConfirm("");
  };

  const footer = running ? undefined : waiting ? (
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="secondary" size="md" onClick={() => onCancel(waiting.id)}>
        {t("action.cancel")}
      </Button>
    </div>
  ) : (
    <div className="space-y-4">
      {unfinished ? null : (
        <div className="space-y-2">
          <label htmlFor={confirmId} className="block text-sm text-on-surface-variant">
            {t("modal.delete_vault.confirm")}
          </label>
          <p className="font-mono text-xs text-on-surface-variant">{vault.id}</p>
          <input
            id={confirmId}
            type="text"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
            }}
            autoComplete="off"
            spellCheck={false}
            disabled={hold !== null}
            className={settingsControlClass}
          />
        </div>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="md" onClick={onClose}>
          {t("action.cancel")}
        </Button>
        <Button variant="danger" size="md" disabled={!canSubmit} onClick={submit}>
          {t(unfinished ? "action.continue_delete" : "modal.delete_vault.submit")}
        </Button>
      </div>
    </div>
  );

  return (
    <Modal
      open
      title={t("modal.delete_vault.title")}
      titleIcon={VAULT_SETTINGS_MENU_ICON.delete}
      contextTitle={vault.displayName}
      onClose={onClose}
      panelClassName="max-w-lg"
      footer={footer}
    >
      {running ? (
        <div className="space-y-2">
          <JobProgressBar
            progress={running.progress}
            startedAt={running.startedAt}
            label={t("modal.delete_vault.title")}
            copy={jobStepCopy(running.progress, DELETE_MODE_I18N[running.mode].step)}
          />
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.delete_vault.running")}
          </p>
          {queue.deleteNowOffered ? (
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("modal.delete_vault.running_delete_now")}
            </p>
          ) : null}
        </div>
      ) : waiting ? (
        <div className="space-y-2">
          <JobProgressBar
            progress={null}
            startedAt={null}
            label={t("modal.delete_vault.title")}
            copy={jobStepCopy(null, DELETE_MODE_I18N[waiting.mode].step)}
          />
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.delete.queued_note")}
          </p>
        </div>
      ) : unfinished ? (
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {t("modal.delete_vault.unfinished", { mode: t(DELETE_MODE_I18N[recordedMode].title) })}
        </p>
      ) : (
        <div className="space-y-4">
          <p className="text-sm leading-relaxed text-on-surface-variant">
            {t("modal.delete_vault.help")}
          </p>
          {hold ? (
            <p className="text-sm text-on-surface-variant">{t(VAULT_DELETE_HOLD_I18N_KEY[hold])}</p>
          ) : null}
          <DeleteModeChoice value={mode} onChange={setMode} disabled={hold !== null} />
          <SwitchRow
            checked={hasOutsideBackups && removeOutsideBackups}
            disabled={hold !== null || !hasOutsideBackups}
            onChange={setRemoveOutsideBackups}
            label={t("modal.delete_vault.outside_backups")}
            hint={t(
              hasOutsideBackups
                ? "modal.delete_vault.outside_backups_help"
                : "modal.delete_vault.outside_backups_none",
            )}
          />
        </div>
      )}
    </Modal>
  );
}
