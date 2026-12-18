import { useCallback, useEffect, useRef, useState } from "react";
import type { VaultService } from "../services/vault/VaultService";
import { markdownLinkHref, linkWarnings } from "../domain/file-manager/markdownLink";

interface LinkRequest {
  url: string;
  warnings: ReturnType<typeof linkWarnings>;
  open: (url: string) => void;
}

/** Keep a decision tied to one link and one active workspace. */
export function useVaultLinks(
  vaultId: string,
  active: boolean,
  service: VaultService,
  saveFailed: () => void,
) {
  const current = useRef<LinkRequest | null>(null);
  const [pending, setPending] = useState<LinkRequest | null>(null);
  const [skip, setSkip] = useState(false);
  const cancel = useCallback(() => {
    current.current = null;
    setPending(null);
    setSkip(false);
  }, []);
  useEffect(() => {
    cancel();
    return () => {
      current.current = null;
    };
  }, [active, vaultId, cancel]);

  const request = useCallback(
    (raw: string, label: string, open: LinkRequest["open"]) => {
      const url = markdownLinkHref(raw);
      if (!active || !url || current.current) return;
      const warnings = linkWarnings(url, label);
      if (!warnings.length) {
        open(url);
        return;
      }
      const link = { url, open, warnings };
      current.current = link;
      void service
        .getSettings(vaultId)
        .catch(() => null)
        .then((settings) => {
          if (current.current !== link) return;
          if (settings?.file_manager.confirm_suspicious_links === false) {
            current.current = null;
            open(url);
          } else setPending(link);
        });
    },
    [active, service, vaultId],
  );

  const confirm = () => {
    if (!active || !pending || current.current !== pending) return;
    cancel();
    pending.open(pending.url);
    if (skip) {
      void service
        .getSettings(vaultId)
        .then(async (settings) => {
          if (!settings) throw new Error("vault settings unavailable");
          await service.registerSettings(vaultId, {
            ...settings,
            file_manager: { ...settings.file_manager, confirm_suspicious_links: false },
          });
        })
        .catch(saveFailed);
    }
  };
  return {
    request,
    url: pending?.url,
    warnings: pending?.warnings ?? [],
    confirm,
    cancel,
    skip,
    setSkip,
  };
}
