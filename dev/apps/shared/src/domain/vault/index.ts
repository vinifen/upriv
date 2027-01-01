export type {
  PasswordChangeState,
  StorageMode,
  VaultDeleteHold,
  VaultDisplayStatus,
  VaultPipelineListStatus,
  VaultRow,
  VaultRowStop,
  VaultRowWork,
  BackupsFollowWork,
  VaultSession,
} from "./types";
export {
  STORAGE_MODES,
  isVaultBlockingDataFolderChange,
  isVaultDeleteUnfinished,
  isVaultSessionLive,
  isVaultFileManagerEligible,
  isVaultFileManagerRetained,
  isVaultDisplayStatusQuiet,
  isVaultPipelineDisplayBusy,
  isVaultOpenCredentialResumeStatus,
  isVaultOpenResumeTarget,
  vaultCloseNowOffered,
  vaultDeleteNowOffered,
  isVaultCloseQueued,
  isVaultListRowUnlockTarget,
  listHasVaultBlockingDataFolderChange,
  listHasLiveVaultSession,
  resolveVaultDisplayStatus,
  resolveVaultListStatus,
  storageModeIsPlaintext,
  vaultDeleteHold,
  vaultRowJobWork,
  vaultRowWorkClock,
} from "./types";
export type { VaultLifecycleIntent, VaultLifecycleRequest } from "./lifecycle";
export { canRunIdleAutoClose } from "./lifecycle";
export type {
  IdleAutoCloseDecision,
  IdleAutoClosePlan,
  IdleAutoCloseTarget,
  IdleAutoCloseWarning,
  IdleLockResult,
  IdleVaultClock,
} from "./idleAutoClose";
export {
  applyIdleActivity,
  capIdleTimerMs,
  decideIdleAutoClose,
  IDLE_AUTO_CLOSE_MAX_TIMER_MS,
  IDLE_AUTO_CLOSE_MINUTES_MAX,
  IDLE_AUTO_CLOSE_MINUTES_MIN,
  IDLE_AUTO_CLOSE_WARN_SECONDS,
  idleLimitMs,
  idleWarnLeadMs,
  idleWarnLeadSeconds,
  idleWarningText,
  planIdleAutoClose,
  restartIdleClock,
  shiftIdleClocksForWake,
  syncIdleClocks,
} from "./idleAutoClose";
export { VAULT_DISPLAY_NAME_MAX_LENGTH } from "./constants";
export {
  validateDisplayName,
  liveDisplayNameError,
  vaultDisplayLetters,
  type DisplayNameValidationCode,
} from "./displayName";
export { displayNameErrorMessage } from "./errors/nameMessages";
export { confirmsVaultId, textForFileName, vaultIdOf } from "./vaultId";
export {
  parseTakenVaultName,
  vaultNameHolder,
  vaultNameMessage,
  vaultNamesTaken,
  vaultNameTakenMessage,
  vaultRenameMessage,
  type TakenVaultName,
} from "./vaultName";
export {
  VAULT_DELETE_HOLD_I18N_KEY,
  vaultStatusTone,
  vaultToneRuns,
  type VaultStatusTone,
  vaultStatusLabelKey,
  type VaultStatusRowFlags,
} from "./statusTokens";
/** Rust wire codes + UI i18n. */
export { isVaultErrorCode, VAULT_ERROR_CODES } from "./errors/codes";
export type { VaultErrorCode } from "./errors/codes";
export { isVaultSessionGone } from "./errors/sessionGone";
export {
  insufficientRam,
  insufficientRamMessage,
  insufficientRamText,
  sizedErrorMessage,
  type ErrorMessage,
  type InsufficientRam,
  type InsufficientRamOptions,
} from "./errors/insufficientRam";
export {
  errorOnPasswordField,
  isVaultCredentialChallengeI18nKey,
  offersVaultRebuild,
  requireVaultErrorI18nKey,
  vaultErrorI18nKey,
} from "./errors/messages";
export type { VaultErrorI18nKey } from "./errors/messages";
export { windowFailure, windowShowsFailure, type WindowFailure } from "./windowFailure";
export { parseVaultRebuildResult, vaultRebuiltToast } from "./rebuild";
export { parseStorageChangeResult, type StorageChangeResult } from "./storageChange";
export {
  parseVaultDeleteOutcome,
  type VaultDeleteOutcome,
  type VaultDeleteRequest,
} from "./delete";
export type { VaultRebuildResult } from "./rebuild";
export {
  kdfChangeToast,
  parseBackupSkip,
  parseBlobsUpdate,
  parseKdfChangeResult,
  parsePasswordChangeFinishResult,
  parsePasswordChangeResult,
  parseVaultKeyStatus,
  passwordChangeSpaceShort,
  passwordChangeUnreadFile,
  passwordChangeToast,
  type BackupSkip,
  type BlobsUpdate,
  type KdfChangeResult,
  type KeyCopies,
  type PasswordChangeFinishResult,
  type PasswordChangeResult,
  type PasswordChangeSpace,
  type Sizes,
  type VaultKeyStatus,
} from "./keyChanges";
