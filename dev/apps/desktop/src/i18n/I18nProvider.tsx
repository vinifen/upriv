import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { I18nContext, type I18nContextValue } from "./context";
import {
  catalogTranslator,
  DATE_ORDERS,
  DEFAULT_LOCALE,
  interpolate,
  loadLocale,
  TIME_FORMATS,
  type DateFormat,
  type DateOrder,
  type TimeFormat,
} from "@upriv/shared";
import type { I18nCatalog, I18nKey, I18nParams, LocaleId } from "./types";

interface I18nProviderProps {
  locale?: LocaleId;
  timeFormat?: TimeFormat;
  dateOrder?: DateOrder;
  children: ReactNode;
}

function createFallbackValue(locale: LocaleId, dateFormat: DateFormat): I18nContextValue {
  const catalog = {} as I18nCatalog;
  const t = (key: I18nKey, params?: I18nParams): string => interpolate(key, params);
  return { locale, catalog, t, dateFormat, ready: false };
}

export function I18nProvider({
  locale = DEFAULT_LOCALE,
  timeFormat = TIME_FORMATS[0],
  dateOrder = DATE_ORDERS[0],
  children,
}: I18nProviderProps) {
  const [activeLocale, setActiveLocale] = useState(locale);
  const [catalog, setCatalog] = useState<I18nCatalog | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadLocale(locale)
      .catch(() => (locale === DEFAULT_LOCALE ? null : loadLocale(DEFAULT_LOCALE)))
      .then((loaded) => {
        if (cancelled) return;
        // Empty catalog: `t()` returns the key so the UI stays navigable.
        setCatalog(loaded ?? ({} as I18nCatalog));
        setActiveLocale(locale);
        document.documentElement.lang = locale;
      })
      .catch(() => {
        if (!cancelled) setCatalog({} as I18nCatalog);
      });
    return () => {
      cancelled = true;
    };
  }, [locale]);

  const value = useMemo<I18nContextValue>(() => {
    const dateFormat: DateFormat = { locale: activeLocale, timeFormat, dateOrder };
    if (!catalog) return createFallbackValue(activeLocale, dateFormat);
    const t = catalogTranslator(catalog);
    return { locale: activeLocale, catalog, t, dateFormat, ready: true };
  }, [activeLocale, catalog, timeFormat, dateOrder]);

  if (!catalog) return null;

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within I18nProvider");
  }
  return ctx;
}

/** Shorthand for `useI18n().t`. */
export function useTranslation() {
  const { t, locale, catalog, dateFormat, ready } = useI18n();
  return { t, locale, catalog, dateFormat, ready };
}
