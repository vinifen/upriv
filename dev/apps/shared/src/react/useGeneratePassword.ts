import { useCallback, useEffect, useRef, useState } from "react";
import { findPasswordWeaknesses } from "../domain";
import type { VaultSecurityService } from "../services/vault-security/VaultSecurityService";

const MAX_ATTEMPTS = 4;

export interface UseGeneratePasswordOptions {
  /** Backing service (`password_generate`); `null` hides/disables generation. */
  vaultSecurity: Pick<VaultSecurityService, "generatePassword"> | null;
  length: number;
  /** Public text checked by `findPasswordWeaknesses` (e.g. vault display name). */
  vaultText?: readonly string[];
  /** Existing password to stay distinct from (current password or vault password). */
  avoidPassword?: string;
  onGenerated: (password: string) => void;
}

/**
 * Generates a random password via `upriv-core` (`password_generate`), making
 * up to 4 attempts if a rare random draw trips `findPasswordWeaknesses`
 * against the vault's public text or current password.
 */
export function useGeneratePassword({
  vaultSecurity,
  length,
  vaultText = [],
  avoidPassword = "",
  onGenerated,
}: UseGeneratePasswordOptions) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const busyRef = useRef(false);
  const genRef = useRef(0);
  const mountedRef = useRef(true);
  const latestRef = useRef({ length, vaultText, avoidPassword, onGenerated });
  latestRef.current = { length, vaultText, avoidPassword, onGenerated };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
      busyRef.current = false;
    };
  }, []);

  const cancel = useCallback(() => {
    genRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    setFailed(false);
  }, []);

  const generate = useCallback(() => {
    if (!vaultSecurity || busyRef.current) return;
    const gen = ++genRef.current;
    busyRef.current = true;
    setBusy(true);
    setFailed(false);
    const {
      length: targetLength,
      vaultText: checkedVaultText,
      avoidPassword: avoid,
    } = latestRef.current;

    void (async () => {
      try {
        let chosen = "";
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
          const candidate = await vaultSecurity.generatePassword(targetLength);
          if (!mountedRef.current || genRef.current !== gen) return;
          chosen = candidate;
          if (
            candidate !== avoid &&
            findPasswordWeaknesses(candidate, checkedVaultText, avoid).length === 0
          ) {
            break;
          }
        }
        if (!mountedRef.current || genRef.current !== gen || !chosen) return;
        latestRef.current.onGenerated(chosen);
      } catch {
        if (mountedRef.current && genRef.current === gen) setFailed(true);
      } finally {
        if (genRef.current === gen) {
          busyRef.current = false;
          if (mountedRef.current) setBusy(false);
        }
      }
    })();
  }, [vaultSecurity]);

  return {
    generate,
    cancel,
    busy,
    failed,
    clearFailed: useCallback(() => setFailed(false), []),
    available: vaultSecurity !== null,
  };
}
