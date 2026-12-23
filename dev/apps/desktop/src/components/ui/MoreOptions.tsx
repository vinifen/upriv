import { Icon } from "@/components/icons";
import { useTranslation } from "@/i18n";
import { menuItemClass } from "./menuStyles";

/** A menu's last row, which shows the entries that wait under it (`useMoreOptions`). */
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
