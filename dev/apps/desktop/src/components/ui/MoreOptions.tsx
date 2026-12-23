import { useState } from "react";
import { ROW_ROLE_GUARD_MS } from "@upriv/shared";
import { Icon } from "@/components/icons";
import { useTranslation } from "@/i18n";
import { menuItemClass } from "./menuStyles";

interface MenuEntry {
  id: string;
  disabled?: boolean;
  /** Waits under the menu's last row, More options. */
  more?: boolean;
}

/**
 * The rows a menu draws. The entries with `more` wait under one last row
 * (`MoreOptionsRow`), which puts them in its place, in their order, and keeps
 * the menu open. When nothing else would show, they show directly.
 */
export function useMoreOptions<Entry extends MenuEntry>(entries: readonly Entry[]) {
  const [shownAt, setShownAt] = useState<number | null>(null);
  const first = entries.filter((entry) => !entry.more);
  const rest = entries.filter((entry) => entry.more);
  const all = shownAt !== null || first.length === 0;

  return {
    rows: all ? [...first, ...rest] : first,
    /** The More options row shows, after `rows`. */
    waiting: !all && rest.length > 0,
    show: () => setShownAt(Date.now()),
    hide: () => setShownAt(null),
    /** The entry that takes the focus as it shows up; `null` while the others wait. */
    focusId: shownAt === null ? null : (rest.find((entry) => !entry.disabled)?.id ?? null),
    /**
     * Runs a press on a row. One right after the entries showed up is the
     * second half of the press on More options, whose place they took.
     */
    press: (run: () => void) => {
      if (shownAt === null || Date.now() - shownAt >= ROW_ROLE_GUARD_MS) run();
    },
  };
}

export function MoreOptionsRow({ iconSize, onShow }: { iconSize: number; onShow: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      role="menuitem"
      aria-expanded={false}
      className={menuItemClass}
      onClick={onShow}
    >
      <Icon name="more-horizontal" size={iconSize} className="shrink-0 text-on-surface-variant" />
      {t("app.menu.more")}
    </button>
  );
}
