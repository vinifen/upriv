import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { catalogTranslator, DATE_ORDERS, DEFAULT_LOCALE, TIME_FORMATS } from "@upriv/shared";
import type { DateOrder, I18nCatalog, LocaleId, TimeFormat } from "@upriv/shared";
import { I18nContext, type I18nContextValue } from "./context";
import { loadMobileLocaleSync } from "./loadMobileLocale";

export function I18nProvider({
  locale = DEFAULT_LOCALE,
  timeFormat = TIME_FORMATS[0],
  dateOrder = DATE_ORDERS[0],
  children,
}: {
  locale?: LocaleId;
  timeFormat?: TimeFormat;
  dateOrder?: DateOrder;
  children: ReactNode;
}) {
  const [activeLocale, setActiveLocale] = useState(locale);
  const [catalog, setCatalog] = useState<I18nCatalog>(() => loadMobileLocaleSync(locale));

  useEffect(() => {
    setCatalog(loadMobileLocaleSync(locale));
    setActiveLocale(locale);
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale: activeLocale,
      catalog,
      t: catalogTranslator(catalog),
      dateFormat: { locale: activeLocale, timeFormat, dateOrder },
      ready: true,
    }),
    [activeLocale, catalog, timeFormat, dateOrder],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}

export function useTranslation() {
  const { t, locale, catalog, dateFormat, ready } = useI18n();
  return { t, locale, catalog, dateFormat, ready };
}
