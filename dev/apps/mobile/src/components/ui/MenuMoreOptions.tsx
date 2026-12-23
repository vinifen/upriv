import { Children, type ReactNode } from "react";
import { useTranslation } from "@/i18n";
import { useDropdownPanel } from "./DropdownPanel";
import { MenuActionItem } from "./MenuActionItem";

interface MenuMoreOptionsProps {
  /** The menu shows nothing else, so these entries show directly. */
  alone?: boolean;
  children: ReactNode;
}

/**
 * The entries of a menu that wait under its last row, More options, which
 * puts them in its place and keeps the menu open (desktop `more` parity).
 */
export function MenuMoreOptions({ alone = false, children }: MenuMoreOptionsProps) {
  const { t } = useTranslation();
  const { moreShownAt, showMore } = useDropdownPanel();
  if (Children.toArray(children).length === 0) return null;
  if (alone || moreShownAt !== null) return <>{children}</>;
  return (
    <MenuActionItem icon="more-horizontal" label={t("app.menu.more")} expands onPress={showMore} />
  );
}
