import { useEffect, useRef, useState } from "react";
import type { DataFolderService } from "../services";

/**
 * The data folder in use, for the folder lists to name the folders their
 * fixed choices stand for. `null` while it is read, while `active` is off,
 * or when no data folder answers: the choices then show no folder.
 * `locale` seeds `app_settings.toml` only if the resolve writes it new.
 */
export function useDataFolderPath(
  service: DataFolderService,
  locale: string,
  active = true,
): string | null {
  const [path, setPath] = useState<string | null>(null);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    service.resolve({ initialSettings: { locale: localeRef.current } }).then(
      (resolved) => {
        if (!cancelled) setPath(resolved.status === "found" ? resolved.rootPath : null);
      },
      () => {
        if (!cancelled) setPath(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, service]);
  return path;
}
