import { forwardRef, type ComponentProps } from "react";
import { useMoreOptions } from "@upriv/shared/react";
import type { IconName } from "@/components/icons";
import { useTranslation } from "@/i18n";
import { DropdownPanel, useDropdownPanelClose, type DropdownPanelHandle } from "./DropdownPanel";
import { MenuRow } from "./MenuActionItem";

export interface DropdownMenuItem {
  id: string;
  label: string;
  icon?: IconName;
  /** A second line under the label: why a disabled item waits, for one. */
  description?: string;
  /** Deletes something: the error color. */
  danger?: boolean;
  /** An item that turns something on and off: a check while it is on. */
  checked?: boolean;
  /** It cannot be chosen now: it waits under More options. */
  disabled?: boolean;
  /** Not used every day: it waits under the menu's last row, More options. */
  more?: boolean;
  onSelect: () => void;
}

type PanelProps = Omit<ComponentProps<typeof DropdownPanel>, "children" | "onOpen" | "ref">;

interface DropdownMenuProps extends PanelProps {
  items: readonly DropdownMenuItem[];
}

type MenuEntries = ReturnType<typeof useMoreOptions<DropdownMenuItem>>;

/** Inside the panel: a choice closes the menu, More options keeps it open. */
function MenuRows({ more }: { more: MenuEntries }) {
  const { t } = useTranslation();
  const close = useDropdownPanelClose();
  return (
    <>
      {more.rows.map((item) => (
        <MenuRow
          key={item.id}
          icon={item.icon}
          label={item.label}
          description={item.description}
          danger={item.danger}
          selected={item.checked}
          disabled={item.disabled}
          onPress={() =>
            more.press(() => {
              item.onSelect();
              close();
            })
          }
        />
      ))}
      {more.waiting ? (
        <MenuRow
          icon="more-horizontal"
          label={t("app.menu.more")}
          expands
          onPress={() => more.show()}
        />
      ) : null}
    </>
  );
}

/**
 * A menu of actions (desktop `DropdownMenu` parity), titled by its `heading`,
 * or its `label` when it has none. What waits under More options is
 * `useMoreOptions`'s to say, as on desktop.
 */
export const DropdownMenu = forwardRef<DropdownPanelHandle, DropdownMenuProps>(
  function DropdownMenu({ items, ...panel }, ref) {
    const more = useMoreOptions(items);
    return (
      <DropdownPanel
        ref={ref}
        {...panel}
        heading={panel.heading ?? panel.label}
        onOpen={more.start}
      >
        <MenuRows more={more} />
      </DropdownPanel>
    );
  },
);
