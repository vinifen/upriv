import { RpcError } from "../../domain/core-rpc/errors";
import { delayMs } from "../../domain/timing/delay";
import { VAULT_ERROR_CODES } from "../../domain/vault/errors/codes";
import {
  GENERATED_PASSWORD_LENGTH_MAX,
  GENERATED_PASSWORD_LENGTH_MIN,
  GENERATED_VAULT_PASSWORD_LENGTH,
} from "../../domain/app-settings";
import type { VaultStorage } from "../../domain/vault-settings";
import { setMockVaultKdfCost } from "../vault/mockVaultHeaderKdf";
import type { VaultSecurityService } from "./VaultSecurityService";

/**
 * Expo Go only. Reports success without rewriting `store/`. Live desktop and
 * native factories call `vault_change_password`, `vault_change_password_finish`,
 * `vault_change_kdf`, `vault_change_storage`, `vault_blobs_update`,
 * `vault_key_status`, `vault_rebuild`, and `password_generate`. A mock
 * vault's header and index always open, so a rebuild is refused.
 */
const MOCK_WRONG_PASSWORD = "wrong";
const MOCK_CHANGE_PASSWORD_MS = 700;
const MOCK_CHANGE_KDF_MS = 900;
const MOCK_CHANGE_STORAGE_MS = 600;
const MOCK_REBUILD_MS = 500;

const MOCK_PASSWORD_CLASSES = [
  "ABCDEFGHJKLMNPQRSTUVWXYZ",
  "abcdefghijkmnopqrstuvwxyz",
  "23456789",
  "!@#$%&*-_=+?",
] as const;
const MOCK_PASSWORD_ALPHABET = MOCK_PASSWORD_CLASSES.join("");
const MOCK_MIN_DISTINCT_CHARS = 8;

function mockRandomIndex(max: number): number {
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (a: Uint32Array) => void } })
    .crypto;
  if (cryptoApi?.getRandomValues) {
    const limit = Math.floor(0x1_0000_0000 / max) * max;
    const buf = new Uint32Array(1);
    for (;;) {
      cryptoApi.getRandomValues(buf);
      if (buf[0] < limit) return buf[0] % max;
    }
  }
  return Math.floor(Math.random() * max);
}

function mockMeetsMix(chars: readonly string[]): boolean {
  const seen = new Set(chars);
  if (seen.size < MOCK_MIN_DISTINCT_CHARS) return false;
  return MOCK_PASSWORD_CLASSES.every((cls) => chars.some((ch) => cls.includes(ch)));
}

function mockGeneratePassword(length: number): string {
  const raw = Number.isFinite(length) ? Math.trunc(length) : GENERATED_VAULT_PASSWORD_LENGTH;
  const target = Math.max(
    GENERATED_PASSWORD_LENGTH_MIN,
    Math.min(GENERATED_PASSWORD_LENGTH_MAX, raw),
  );
  for (;;) {
    const chars: string[] = [];
    for (let i = 0; i < target; i += 1) {
      chars.push(MOCK_PASSWORD_ALPHABET[mockRandomIndex(MOCK_PASSWORD_ALPHABET.length)]);
    }
    if (mockMeetsMix(chars)) return chars.join("");
  }
}

function rejectWrongPassword(password: string): void {
  if (password.trim() === MOCK_WRONG_PASSWORD) {
    throw new RpcError(VAULT_ERROR_CODES.WRONG_PASSWORD, "mock: wrong vault password");
  }
}

export interface MockVaultSecurityHooks {
  /** Expo Go stamps `password_changed_at` on the in-memory settings. */
  onPasswordChanged?: (vaultId: string) => void;
  /** Expo Go reads the storage value of the in-memory settings. */
  storageOf?: (vaultId: string) => VaultStorage | null;
  /** Expo Go writes the stored value into the in-memory settings. */
  onStorageChanged?: (vaultId: string, storage: VaultStorage) => void;
}

export function createMockVaultSecurityService(
  hooks?: MockVaultSecurityHooks,
): VaultSecurityService {
  return {
    async changePassword(vaultId, input) {
      await delayMs(MOCK_CHANGE_PASSWORD_MS);
      rejectWrongPassword(input.currentPassword);
      hooks?.onPasswordChanged?.(vaultId);
      return {
        backup: null,
        backupSkipped: input.backUpFirst ? "no_room" : "off",
        unreadable: 0,
        keyCopies: "done",
      };
    },
    async finishPasswordChange(_vaultId, input) {
      await delayMs(MOCK_CHANGE_PASSWORD_MS);
      rejectWrongPassword(input.password);
      return { unreadable: 0, keyCopies: "done" };
    },
    async changeKdf(vaultId, input) {
      await delayMs(MOCK_CHANGE_KDF_MS);
      rejectWrongPassword(input.currentPassword);
      setMockVaultKdfCost(vaultId, input.kdf);
      return { keyCopies: "done", weakerUnlockBackups: 0 };
    },
    async changeStorage(vaultId, input) {
      const current = hooks?.storageOf?.(vaultId);
      if (
        current &&
        current.mode === input.storage.mode &&
        current.plain_files === input.storage.plain_files
      ) {
        throw new RpcError(VAULT_ERROR_CODES.STORAGE_UNCHANGED, "mock: the storage is this one");
      }
      await delayMs(MOCK_CHANGE_STORAGE_MS);
      rejectWrongPassword(input.password);
      hooks?.onStorageChanged?.(vaultId, input.storage);
      return { storage: input.storage };
    },
    async updateBlobs() {
      return { keyCopies: "done", sizes: "done", checks: "done" };
    },
    async keyStatus() {
      return null;
    },
    async rebuildIndex(_vaultId, input) {
      await delayMs(MOCK_REBUILD_MS);
      rejectWrongPassword(input.password);
      throw new RpcError(VAULT_ERROR_CODES.REBUILD_NOT_NEEDED, "mock: the index opens");
    },
    async generatePassword(length = GENERATED_VAULT_PASSWORD_LENGTH) {
      return mockGeneratePassword(length);
    },
  };
}
