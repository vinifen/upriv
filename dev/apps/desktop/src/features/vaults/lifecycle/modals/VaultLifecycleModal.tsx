import { useEffect, useId, useState } from "react";
import { Button, JobStepLine, JobStopButton, Modal, PasswordInput } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  kdfCostLabel,
  lifecycleBusyLabelKey,
  offersVaultRebuild,
  requireVaultErrorI18nKey,
  resolveVaultPasswordHint,
  unlockFolderLine,
  VAULT_ERROR_CODES,
  type ErrorMessage,
  type UnlockedDestination,
  type VaultListItem,
  type VaultRowWork,
} from "@upriv/shared";
import { useUnlockedDestination } from "@upriv/shared/react";
import { rpcVaultUnlockedDestination } from "@/lib/rpc";
import { useVaultLifecycleService } from "@/platform/services";
import { VaultPasswordHintCallout } from "./VaultPasswordHintCallout";
import { SettingsField, UnlockedFolderLineView } from "@/components/settings";

const lifecyclePasswordClass =
  "w-full rounded-lg border border-transparent bg-surface-container-highest px-2.5 py-2 text-sm text-on-surface outline-none focus:border-[var(--accent)] sm:px-3 sm:py-2.5";

interface VaultLifecycleModalProps {
  vault: VaultListItem | null;
  open: boolean;
  submitting?: boolean;
  pipelineStep?: number;
  /** The open in flight for this vault: its clock and its Stop. */
  work?: VaultRowWork | null;
  /** Why the last try failed; a lack of RAM names its sizes. */
  verifyError?: ErrorMessage | null;
  /** Prefill after a failed attempt — the field, not the session RAM map. */
  initialPassword?: string;
  /**
   * Where the files will appear, when the step before the window looked it
   * up. Without it the window looks it up itself and fills the line in.
   */
  destination?: UnlockedDestination | null;
  onClose: () => void;
  onConfirm: (password: string) => void;
  onStop: () => void;
  /**
   * The unlock found the vault's index or header lost: rebuild it with the
   * password typed. The vault list runs the rebuild, so the window closes.
   */
  onRebuild: (password: string) => void;
}

/**
 * Unlock password dialog. Lock starts the close without a dialog. When the
 * vault's index or header is lost, the dialog offers the rebuild from the
 * vault's own data. A password change that did not finish asks for the new
 * password. Before the password it names where the files will appear: a
 * plain-text vault's folder, or an encrypted vault's mount point while its
 * folder is on; and the unlock effort its header states, which sets how long
 * the unlock takes.
 */
export function VaultLifecycleModal({
  vault,
  open,
  submitting = false,
  pipelineStep = 0,
  work = null,
  verifyError = null,
  initialPassword,
  destination = null,
  onClose,
  onConfirm,
  onStop,
  onRebuild,
}: VaultLifecycleModalProps) {
  const { t, locale } = useTranslation();
  const lifecycleService = useVaultLifecycleService();
  const passwordId = useId();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const mode = vault?.storageMode ?? "encrypted_dir";
  const lookedUp = useUnlockedDestination(
    rpcVaultUnlockedDestination,
    vault?.id ?? null,
    mode,
    open && destination === null,
  );
  const folderAnswer = destination ?? lookedUp.answer;

  useEffect(() => {
    if (!open) {
      setPassword("");
      return;
    }
    setPassword(initialPassword ?? "");
    setError(null);
  }, [open, vault?.id, initialPassword]);

  useEffect(() => {
    if (!verifyError) return;
    setError(t(verifyError.key, verifyError.params));
  }, [t, verifyError]);

  if (!open || !vault) return null;

  const handleConfirm = () => {
    if (!lifecycleService.validateLifecyclePassword(password)) {
      setError(t(requireVaultErrorI18nKey(VAULT_ERROR_CODES.WRONG_PASSWORD)));
      return;
    }
    setError(null);
    onConfirm(password);
  };

  const canSubmit = !submitting && lifecycleService.validateLifecyclePassword(password);
  const passwordHint = resolveVaultPasswordHint(vault);
  // Shown for the password that found the index or header lost; editing it hides the offer.
  const rebuildOffered =
    !submitting && error !== null && offersVaultRebuild(verifyError?.key ?? null);
  const headerLost =
    verifyError?.key === requireVaultErrorI18nKey(VAULT_ERROR_CODES.HEADER_UNREADABLE);
  const busyKey = lifecycleBusyLabelKey("unlock", pipelineStep);

  return (
    <Modal
      open={open}
      title={t("unlock.title")}
      titleIcon="lock-open"
      contextTitle={vault.displayName}
      onClose={onClose}
      dismissible
      panelClassName="max-w-md"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {submitting && work?.stop ? (
            <JobStopButton
              size="sm"
              stoppingSince={work.stoppingSince}
              stoppable={work.stop !== "final"}
              onStop={onStop}
            />
          ) : rebuildOffered ? (
            <Button variant="primary" size="sm" onClick={() => onRebuild(password)}>
              {t("unlock.rebuild")}
            </Button>
          ) : (
            <Button variant="primary" size="sm" disabled={!canSubmit} onClick={handleConfirm}>
              {t("unlock.submit")}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4 px-0.5 pb-1">
        {vault.passwordChange === "pending" && error === null ? (
          <p className="text-sm text-on-surface">{t("unlock.password_change_pending")}</p>
        ) : null}
        <UnlockedFolderLineView
          checking={destination === null && lookedUp.checking}
          line={folderAnswer ? unlockFolderLine(folderAnswer, mode) : null}
          checkingKey="unlock.folder.checking"
        />
        {vault.kdf ? (
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("unlock.effort", { effort: kdfCostLabel(vault.kdf, locale, t) })}
          </p>
        ) : null}
        <div className="space-y-2">
          <SettingsField label={t("unlock.password")} htmlFor={passwordId}>
            <PasswordInput
              id={passwordId}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && canSubmit) handleConfirm();
              }}
              autoComplete="current-password"
              autoFocus
              inputClassName={lifecyclePasswordClass}
            />
          </SettingsField>
          {passwordHint ? <VaultPasswordHintCallout hint={passwordHint} /> : null}
        </div>
        {error ? <p className="text-sm text-on-error-container">{error}</p> : null}
        {rebuildOffered ? (
          <p className="text-sm text-on-surface-variant">
            {t(headerLost ? "unlock.rebuild_header_help" : "unlock.rebuild_help")}
          </p>
        ) : null}
        {/* Stop counts its own wait; the line shows the step until then. */}
        {submitting && work?.stop !== "stopping" ? (
          <JobStepLine text={t(busyKey)} startedAt={work?.startedAt ?? null} />
        ) : null}
      </div>
    </Modal>
  );
}
