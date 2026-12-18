import {
  CLOSING_BACKUP_STEP,
  CLOSING_DONE_STEP,
  CLOSING_ERASE_STEP,
  CLOSING_ROTATE_STEP,
  CLOSING_FLUSH_STEP,
  LIVE_CLOSING_PIPELINE_STEP_COUNT,
  LIVE_OPENING_PIPELINE_STEP_COUNT,
  borrowSessionRamPassword,
  isLifecyclePasswordPresent,
  isVaultPipelineError,
  waitForClose,
  type VaultLifecycleService,
} from "@upriv/shared";
import {
  rpcPlainRecordForget,
  rpcVaultClose,
  rpcVaultCloseHurry,
  rpcVaultClosePhase,
  rpcVaultOpen,
  rpcVaultUnlockedFolderAttach,
} from "@/lib/rpc";

/** Short-lived handoff while an unlock starts — consumed before `vault_open` returns. */
const vaultPasswordInRam = new Map<string, string>();

/** Desktop → daemon `vault_open` / `vault_close`, and the unlocked folder after an open. */
export const desktopVaultLifecycleService: VaultLifecycleService = {
  setPasswordInSession(vaultId, password) {
    vaultPasswordInRam.set(vaultId, password);
  },

  clearPasswordInSession(vaultId) {
    vaultPasswordInRam.delete(vaultId);
  },

  openingStepCount: LIVE_OPENING_PIPELINE_STEP_COUNT,
  closingStepCount: LIVE_CLOSING_PIPELINE_STEP_COUNT,

  async runOpeningPipeline(vaultId, onStep, job) {
    onStep(0);
    const password = borrowSessionRamPassword(vaultPasswordInRam, vaultId);
    const opened = await rpcVaultOpen(vaultId, password, job);
    onStep(1);
    return opened;
  },

  async runClosingPipeline(vaultId, onStep, reason = "user") {
    onStep(CLOSING_FLUSH_STEP);
    const outcome = await waitForClose(
      rpcVaultClose(vaultId, reason),
      () => rpcVaultClosePhase(vaultId),
      {
        onErase: () => onStep(CLOSING_ERASE_STEP),
        onRotate: () => onStep(CLOSING_ROTATE_STEP),
        onBackup: (progress) => onStep(CLOSING_BACKUP_STEP, progress),
      },
    );
    onStep(CLOSING_DONE_STEP);
    return outcome;
  },

  hurryClose(vaultId, backupOnly) {
    return rpcVaultCloseHurry(vaultId, backupOnly);
  },

  attachUnlockedFolder(vaultId, job, decision) {
    return rpcVaultUnlockedFolderAttach(vaultId, job, decision);
  },

  forgetPlainRecord(vaultId, forget) {
    return rpcPlainRecordForget(vaultId, forget);
  },

  validateLifecyclePassword(password) {
    return isLifecyclePasswordPresent(password);
  },

  isPipelineError: isVaultPipelineError,

  pipelineErrorCode(error) {
    return error.code;
  },
};
