import { useCallback, useEffect, useRef, useState } from "react";
import { useVaultService } from "@/platform/services";
import { peekVaultSettings, type VaultSettings } from "@upriv/shared";

export function useVaultSettings(vaultId: string | null, open: boolean) {
  const vaultService = useVaultService();
  const [settings, setSettings] = useState<VaultSettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const genRef = useRef(0);
  const loadedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !vaultId) {
      genRef.current += 1;
      loadedIdRef.current = null;
      setSettings(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    if (loadedIdRef.current === vaultId) return;
    const gen = ++genRef.current;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSettings(peekVaultSettings(vaultId) ?? null);
    void vaultService
      .getSettings(vaultId)
      .then((read) => {
        if (cancelled || gen !== genRef.current) return;
        if (!read) {
          setLoadError(new Error("missing settings"));
          return;
        }
        loadedIdRef.current = read.vault.id;
        setSettings(read);
      })
      .catch((error: unknown) => {
        if (cancelled || gen !== genRef.current) return;
        setLoadError(error);
      })
      .finally(() => {
        if (cancelled || gen !== genRef.current) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, vaultId, vaultService, loadAttempt]);

  const replaceSettings = useCallback((next: VaultSettings) => {
    loadedIdRef.current = next.vault.id;
    setSettings(next);
  }, []);

  const invalidateLoad = useCallback(() => {
    genRef.current += 1;
    setLoading(false);
  }, []);

  const retryLoad = useCallback(() => {
    setLoadAttempt((n) => n + 1);
  }, []);

  return {
    settings,
    loading,
    loadError,
    replaceSettings,
    invalidateLoad,
    retryLoad,
  };
}
