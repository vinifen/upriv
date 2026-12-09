import type { VaultSecurityService } from "@upriv/shared";
import {
  rpcPasswordGenerate,
  rpcVaultBlobsUpdate,
  rpcVaultChangeKdf,
  rpcVaultChangePassword,
  rpcVaultChangeStorage,
  rpcVaultKeyStatus,
  rpcVaultPasswordChangeFinish,
  rpcVaultRebuild,
} from "@/lib/rpc";

/**
 * Native → `vault_change_password`, `vault_password_change_finish`,
 * `vault_change_kdf`, `vault_change_storage`, `vault_blobs_update`,
 * `vault_key_status`, `vault_rebuild`, and `password_generate`.
 */
export const nativeVaultSecurityService: VaultSecurityService = {
  changePassword(vaultId, input) {
    return rpcVaultChangePassword(vaultId, input);
  },

  finishPasswordChange(vaultId, input) {
    return rpcVaultPasswordChangeFinish(vaultId, input.password, input.job);
  },

  changeKdf(vaultId, input) {
    return rpcVaultChangeKdf(vaultId, input.currentPassword, input.kdf, input.job);
  },

  changeStorage(vaultId, input) {
    return rpcVaultChangeStorage(vaultId, input.password, input.storage, input.job);
  },

  updateBlobs(vaultId, job) {
    return rpcVaultBlobsUpdate(vaultId, job);
  },

  keyStatus(vaultId) {
    return rpcVaultKeyStatus(vaultId);
  },

  rebuildIndex(vaultId, input) {
    return rpcVaultRebuild(vaultId, input.password, input.job);
  },

  generatePassword(length) {
    return rpcPasswordGenerate(length);
  },
};
