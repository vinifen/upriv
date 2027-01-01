import { useLayoutEffect, type CSSProperties } from "react";
import {
  DEFAULT_UI_THEME,
  OPENING_COVER_FADE_MS,
  cssCustomProperties,
  isLightTheme,
} from "@upriv/shared";
import type { DataFolderGateView } from "@upriv/shared/react";
import { UprivAppIcon } from "@/components/brand/UprivAppIcon";
import { Button } from "@/components/ui";
import { acquireScrollLock, releaseScrollLock } from "@/components/ui/scrollLock";
import { useTranslation } from "@/i18n";

const COVER_STYLE = {
  ...cssCustomProperties(DEFAULT_UI_THEME),
  colorScheme: isLightTheme(DEFAULT_UI_THEME) ? "light" : "dark",
  transitionDuration: `${OPENING_COVER_FADE_MS}ms`,
} as CSSProperties;

const STATUS_CLASS = "max-w-sm text-sm leading-relaxed text-on-surface-variant";

/**
 * React twin of the `index.html` splash (same color, logo, and position), in
 * the default theme: it covers the app while a data folder opens, so the
 * saved theme, language, and rows of that one never change in sight.
 */
export function OpeningCover({ phase, line, stuck, retry, giveUp }: DataFolderGateView["cover"]) {
  const { t } = useTranslation();
  const up = phase === "up";
  // The page under it shows no scroll bar beside the icon.
  useLayoutEffect(() => {
    if (!up) return;
    acquireScrollLock();
    return () => releaseScrollLock();
  }, [up]);
  if (phase === "gone") return null;
  return (
    <div
      className={[
        "fixed inset-0 z-[205] bg-background transition-opacity ease-in",
        phase === "fading" ? "pointer-events-none opacity-0" : "opacity-100",
      ].join(" ")}
      style={COVER_STYLE}
      aria-busy={up}
    >
      <UprivAppIcon className="absolute left-1/2 top-1/2 h-24 w-24 -translate-x-1/2 -translate-y-1/2" />
      <div className="absolute inset-x-6 top-[calc(50%+4.5rem)] flex flex-col items-center gap-3 text-center">
        {stuck !== null ? (
          <>
            <p className={STATUS_CLASS} role="alert">
              {stuck}
            </p>
            <Button variant="primary" size="md" onClick={retry}>
              {t("action.retry")}
            </Button>
          </>
        ) : line !== null ? (
          <>
            <span
              className="inline-block h-8 w-8 animate-spin rounded-full border-2 border-accent/30 border-t-accent"
              aria-hidden
            />
            <p className={STATUS_CLASS} role="status">
              {line}
            </p>
            {giveUp !== null ? (
              <Button variant="secondary" size="md" onClick={giveUp}>
                {t("loading.give_up_opening")}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
